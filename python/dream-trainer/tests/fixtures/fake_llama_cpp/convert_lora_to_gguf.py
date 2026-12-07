#!/usr/bin/env python3
"""Test double for llama.cpp's ``convert_lora_to_gguf.py`` (same CLI, real GGUF output).

It writes a LoRA adapter GGUF with gguf-py, keeping the PEFT tensor names (no llama.cpp tensor-name
mapping), so the trainer's invocation, output handling and verification run end to end without a
llama.cpp checkout. ``FAKE_CONVERT_FAIL=1`` makes it exit non-zero; ``FAKE_CONVERT_ARGV=<file>``
records the argv it was called with.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--base", type=Path, required=True)
    p.add_argument("--outtype", default="f32")
    p.add_argument("--outfile", type=Path, required=True)
    p.add_argument("lora_path", type=Path)
    args = p.parse_args()
    if record := os.environ.get("FAKE_CONVERT_ARGV"):
        Path(record).write_text(json.dumps(sys.argv[1:]))
    if os.environ.get("FAKE_CONVERT_FAIL") == "1":
        print("RuntimeError: simulated conversion failure", file=sys.stderr)
        return 3

    import gguf
    import numpy as np
    from safetensors.numpy import load_file

    lparams = json.loads((args.lora_path / "adapter_config.json").read_text())
    hparams = json.loads((args.base / "config.json").read_text())
    tensors = load_file(str(args.lora_path / "adapter_model.safetensors"))
    arch = {"qwen3_5_moe_text": "qwen35moe", "qwen3_5_text": "qwen35"}.get(hparams.get("model_type"), "qwen35moe")

    writer = gguf.GGUFWriter(str(args.outfile), arch)
    writer.add_type(gguf.GGUFType.ADAPTER)
    writer.add_string(gguf.Keys.Adapter.TYPE, "lora")
    writer.add_float32(gguf.Keys.Adapter.LORA_ALPHA, float(lparams["lora_alpha"]))
    dtype = np.float16 if args.outtype == "f16" else np.float32
    for name, value in sorted(tensors.items()):
        base = (
            name.replace("base_model.model.", "")
            .replace(".lora_A.weight", ".weight")
            .replace(".lora_B.weight", ".weight")
        )
        suffix = ".lora_a" if ".lora_A." in name else ".lora_b"
        writer.add_tensor(base + suffix, value.astype(dtype))
    writer.write_header_to_file()
    writer.write_kv_data_to_file()
    writer.write_tensors_to_file()
    writer.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
