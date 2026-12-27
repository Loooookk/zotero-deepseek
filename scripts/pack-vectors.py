"""Build the offline 256-dim zh/en subset of minishlab/potion-multilingual-128M.

python3 scripts/pack-vectors.py <folder containing tokenizer.json and model.safetensors>
Requires NumPy at build time only. Obtain both files from
https://huggingface.co/minishlab/potion-multilingual-128M/tree/73908c3438cf03b6a01bcb9611d62b23d0726f08
"""
from pathlib import Path
import hashlib
import json
import re
import struct
import sys
import numpy as np

source = Path(sys.argv[1])
target = Path(__file__).resolve().parents[1] / "content" / "vendor"
for filename, digest in [
    ("tokenizer.json", "19f1909063da3cfe3bd83a782381f040dccea475f4816de11116444a73e1b6a1"),
    ("model.safetensors", "14b5eb39cb4ce5666da8ad1f3dc6be4346e9b2d601c073302fa0a31bf7943397"),
]:
    h = hashlib.sha256()
    with (source / filename).open("rb") as stream:
        for block in iter(lambda: stream.read(1 << 20), b""):
            h.update(block)
    if h.hexdigest() != digest:
        sys.exit("Unexpected model file: " + filename)

vocab = json.loads((source / "tokenizer.json").read_text())["model"]["vocab"]
path = source / "model.safetensors"
with path.open("rb") as stream:
    size, = struct.unpack("<Q", stream.read(8))
    header = json.loads(stream.read(size))["embeddings"]
assert header["shape"] == [len(vocab), 256] and header["dtype"] == "F32"
vectors = np.memmap(path, dtype="<f4", mode="r", offset=8 + size, shape=tuple(header["shape"]))
pattern = re.compile(r"▁?[a-zA-Z0-9α-ωΑ-Ω\u3400-\u9fff]+|▁")
indices = [i for i, (word, _) in enumerate(vocab) if pattern.fullmatch(word)]
words = "\n".join(vocab[i][0] for i in indices)
(target / "potion-zh-en.txt").write_bytes(words.encode("utf-8"))
# Each row has a unigram log probability, a scale, and 128 bytes of packed signed nibbles.
with (target / "potion-zh-en.bin").open("wb") as out:
    out.write(struct.pack("<4sIII", b"ZDS1", len(indices), 256, 136))
    for offset in range(0, len(indices), 4096):
        ids = indices[offset:offset + 4096]
        x = vectors[ids]
        scale = np.maximum(np.max(np.abs(x), axis=1) / 7, 1e-12)
        q = (np.rint(x / scale[:, None]) + 8).astype("u1")
        rows = np.empty(len(ids), dtype=[("logp", "<f4"), ("scale", "<f4"), ("packed", "u1", 128)])
        rows["logp"] = [vocab[i][1] for i in ids]
        rows["scale"] = scale
        rows["packed"] = q[:, 0::2] | (q[:, 1::2] << 4)
        out.write(rows.tobytes())
print("Packed", len(indices), "tokens")
