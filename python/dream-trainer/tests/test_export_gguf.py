"""PEFT → GGUF export.

Unit tests drive :func:`convert_adapter` through injected runners and the fake converter in
``tests/fixtures/fake_llama_cpp``. Tests marked ``llamacpp`` run llama.cpp's real
``convert_lora_to_gguf.py`` at tag b12969 (the one the trainer image pins): from ``OT_LLAMA_CPP_DIR``
when set, otherwise from a sparse checkout the ``real_llama_cpp`` fixture fetches into the user
cache (see ``conftest.py``). In CI a missing converter fails the run instead of skipping.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import torch

from conftest import FAKE_LLAMA_CPP, TINY_CONFIG, save_tiny_base
from ot_dream.export_gguf import (
    ExportError,
    build_command,
    convert_adapter,
    converter_env,
    find_converter,
    inspect_gguf,
    llama_cpp_dir,
    subprocess_runner,
)
from ot_dream.targets import resolve_for_model
from ot_dream.teacher import Interrupted

PATCH = Path(__file__).resolve().parents[1] / "patches" / "0001-lora-merged-shared-input.patch"
R, ALPHA = 4, 8


def make_adapter(base: Path, out: Path, seed: int = 0) -> dict[str, torch.Tensor]:
    """A PEFT adapter on ``base`` over the default targets, with random non-zero A and B."""
    from peft import LoraConfig, get_peft_model
    from safetensors.torch import load_file
    from transformers import AutoModelForCausalLM

    model = AutoModelForCausalLM.from_pretrained(str(base), dtype=torch.float32)
    targets = resolve_for_model(model)
    peft_model = get_peft_model(
        model, LoraConfig(r=R, lora_alpha=ALPHA, target_modules=list(targets.names), lora_dropout=0.0)
    )
    gen = torch.Generator().manual_seed(seed)
    with torch.no_grad():
        for name, p in peft_model.named_parameters():
            if "lora_" in name:
                p.copy_(torch.randn(p.shape, generator=gen) * 0.1)
    peft_model.save_pretrained(str(out))
    cfg = json.loads((out / "adapter_config.json").read_text())
    cfg["base_model_name_or_path"] = str(base)
    (out / "adapter_config.json").write_text(json.dumps(cfg))
    return load_file(str(out / "adapter_model.safetensors"))


@pytest.fixture(scope="module")
def adapter(tiny_base: Path, tmp_path_factory: pytest.TempPathFactory) -> Path:
    out = tmp_path_factory.mktemp("adapter")
    make_adapter(tiny_base, out)
    return out


def test_build_command_matches_the_converter_cli(tmp_path: Path) -> None:
    argv = build_command("py", Path("/l/convert_lora_to_gguf.py"), Path("/b"), Path("/a"), Path("/o.gguf"), "f16")
    assert argv == [
        "py",
        "/l/convert_lora_to_gguf.py",
        "--base",
        "/b",
        "--outtype",
        "f16",
        "--outfile",
        "/o.gguf",
        "/a",
    ]


def test_llama_cpp_dir_resolution(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.delenv("OT_LLAMA_CPP_DIR", raising=False)
    assert llama_cpp_dir() == Path("/opt/llama.cpp")
    monkeypatch.setenv("OT_LLAMA_CPP_DIR", str(tmp_path))
    assert llama_cpp_dir() == tmp_path
    assert llama_cpp_dir("/x") == Path("/x")
    with pytest.raises(ExportError, match="OT_LLAMA_CPP_DIR"):
        find_converter(tmp_path)


def test_converter_env_puts_gguf_py_first(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    (tmp_path / "gguf-py").mkdir()
    monkeypatch.setenv("PYTHONPATH", "/existing")
    monkeypatch.delenv("HF_HUB_OFFLINE", raising=False)
    env = converter_env(tmp_path)
    assert env["PYTHONPATH"] == os.pathsep.join([str(tmp_path / "gguf-py"), "/existing"])
    assert env["HF_HUB_OFFLINE"] == "1"


def test_fake_converter_end_to_end(adapter: Path, tiny_base: Path, tmp_path: Path) -> None:
    record = tmp_path / "argv.json"
    os.environ["FAKE_CONVERT_ARGV"] = str(record)
    try:
        res = convert_adapter(adapter, tiny_base, tmp_path / "a.gguf", expected_alpha=ALPHA, llama_cpp=FAKE_LLAMA_CPP)
    finally:
        del os.environ["FAKE_CONVERT_ARGV"]
    assert res.gguf_path == tmp_path / "a.gguf" and res.gguf_path.is_file()
    assert not (tmp_path / "a.gguf.tmp").exists()
    assert res.summary is not None
    assert res.summary.alpha == ALPHA and res.summary.architecture == "qwen35moe"
    assert res.summary.lora_pairs == 31
    argv = json.loads(record.read_text())
    assert argv[argv.index("--outtype") + 1] == "f16"
    assert argv[argv.index("--outfile") + 1].endswith("a.gguf.tmp")


def test_converter_failure_surfaces_its_stderr(adapter: Path, tiny_base: Path, tmp_path: Path) -> None:
    os.environ["FAKE_CONVERT_FAIL"] = "1"
    try:
        with pytest.raises(ExportError, match=r"exited with 3:\nRuntimeError: simulated conversion failure"):
            convert_adapter(adapter, tiny_base, tmp_path / "a.gguf", llama_cpp=FAKE_LLAMA_CPP)
    finally:
        del os.environ["FAKE_CONVERT_FAIL"]
    assert not (tmp_path / "a.gguf").exists()


def _ok(argv: Any, env: Any, timeout: float, should_stop: Any) -> subprocess.CompletedProcess[str]:
    return subprocess.CompletedProcess(list(argv), 0, "", "")


def test_success_without_output_is_an_error(adapter: Path, tiny_base: Path, tmp_path: Path) -> None:
    with pytest.raises(ExportError, match="wrote no"):
        convert_adapter(adapter, tiny_base, tmp_path / "a.gguf", llama_cpp=FAKE_LLAMA_CPP, runner=_ok)


def test_timeout_is_an_export_error(adapter: Path, tiny_base: Path, tmp_path: Path) -> None:
    def slow(argv: Any, env: Any, timeout: float, should_stop: Any) -> subprocess.CompletedProcess[str]:
        raise subprocess.TimeoutExpired(list(argv), timeout)

    with pytest.raises(ExportError, match="timed out after 5s"):
        convert_adapter(adapter, tiny_base, tmp_path / "a.gguf", llama_cpp=FAKE_LLAMA_CPP, runner=slow, timeout=5)


def test_subprocess_runner_captures_chatty_output(tmp_path: Path) -> None:
    # Far more than a pipe buffer on both streams: temp files, so the child can never block.
    code = "import sys; sys.stdout.write('o' * 300000); sys.stderr.write('e' * 300000); sys.exit(2)"
    res = subprocess_runner([sys.executable, "-c", code], dict(os.environ), 60)
    assert res.returncode == 2 and len(res.stdout) == 300000 and len(res.stderr) == 300000


def test_subprocess_runner_kills_the_child_on_stop(tmp_path: Path) -> None:
    pid_file = tmp_path / "pid"
    code = f"import os, time; open({str(pid_file)!r}, 'w').write(str(os.getpid())); time.sleep(60)"
    started = time.monotonic()

    def stop() -> bool:
        return pid_file.exists()

    stop.reason = "SIGTERM received"  # type: ignore[attr-defined]
    with pytest.raises(Interrupted) as info:
        subprocess_runner([sys.executable, "-c", code], dict(os.environ), 60, stop)
    assert time.monotonic() - started < 20
    assert info.value.reason == "SIGTERM received during the GGUF conversion"
    pid = int(pid_file.read_text())
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)  # reaped, not left running


def test_subprocess_runner_times_out() -> None:
    with pytest.raises(subprocess.TimeoutExpired):
        subprocess_runner([sys.executable, "-c", "import time; time.sleep(60)"], dict(os.environ), 0.6)


def test_stop_during_conversion_leaves_no_partial_output(adapter: Path, tiny_base: Path, tmp_path: Path) -> None:
    def interrupted(argv: Any, env: Any, timeout: float, should_stop: Any) -> subprocess.CompletedProcess[str]:
        assert should_stop()
        Path(argv[argv.index("--outfile") + 1]).write_bytes(b"partial")
        raise Interrupted("SIGTERM received during the GGUF conversion")

    with pytest.raises(Interrupted):
        convert_adapter(
            adapter,
            tiny_base,
            tmp_path / "a.gguf",
            llama_cpp=FAKE_LLAMA_CPP,
            runner=interrupted,
            should_stop=lambda: True,
        )
    assert not (tmp_path / "a.gguf").exists() and not (tmp_path / "a.gguf.tmp").exists()


def test_missing_base_config_is_reported(adapter: Path, tmp_path: Path) -> None:
    with pytest.raises(ExportError, match=r"config\.json not found"):
        convert_adapter(adapter, tmp_path, tmp_path / "a.gguf", llama_cpp=FAKE_LLAMA_CPP)


def _write_gguf(path: Path, tensors: dict[str, np.ndarray], *, alpha: float | None = 8.0, kind: str = "lora") -> None:
    import gguf

    w = gguf.GGUFWriter(str(path), "qwen35moe")
    w.add_type(gguf.GGUFType.ADAPTER)
    w.add_string(gguf.Keys.Adapter.TYPE, kind)
    if alpha is not None:
        w.add_float32(gguf.Keys.Adapter.LORA_ALPHA, alpha)
    for name, value in tensors.items():
        w.add_tensor(name, value)
    w.write_header_to_file()
    w.write_kv_data_to_file()
    w.write_tensors_to_file()
    w.close()


def _runner_writing(tensors: dict[str, np.ndarray], **kw: Any) -> Any:
    def run(argv: Any, env: Any, timeout: float, should_stop: Any) -> subprocess.CompletedProcess[str]:
        _write_gguf(Path(argv[argv.index("--outfile") + 1]), tensors, **kw)
        return subprocess.CompletedProcess(list(argv), 0, "", "")

    return run


PAIR = {
    "blk.0.attn_q.weight.lora_a": np.zeros((4, 64), np.float32),
    "blk.0.attn_q.weight.lora_b": np.zeros((128, 4), np.float32),
}


def test_alpha_mismatch_is_rejected(adapter: Path, tiny_base: Path, tmp_path: Path) -> None:
    runner = _runner_writing(PAIR, alpha=16.0)
    with pytest.raises(ExportError, match=r"alpha=16.0, expected 8"):
        convert_adapter(
            adapter, tiny_base, tmp_path / "a.gguf", expected_alpha=8, llama_cpp=FAKE_LLAMA_CPP, runner=runner
        )
    assert not (tmp_path / "a.gguf").exists()


def test_unpaired_tensors_are_rejected(adapter: Path, tiny_base: Path, tmp_path: Path) -> None:
    runner = _runner_writing({"blk.0.attn_q.weight.lora_a": PAIR["blk.0.attn_q.weight.lora_a"]})
    with pytest.raises(ExportError, match="unpaired"):
        convert_adapter(adapter, tiny_base, tmp_path / "a.gguf", llama_cpp=FAKE_LLAMA_CPP, runner=runner)


def test_non_lora_gguf_is_rejected(tmp_path: Path) -> None:
    _write_gguf(tmp_path / "x.gguf", PAIR, kind="control_vector")
    with pytest.raises(ExportError, match="not a LoRA adapter"):
        inspect_gguf(tmp_path / "x.gguf")


def test_empty_adapter_is_rejected(adapter: Path, tiny_base: Path, tmp_path: Path) -> None:
    runner = _runner_writing({"token_embd.weight": np.zeros((4, 4), np.float32)})
    with pytest.raises(ExportError, match="no LoRA tensors"):
        convert_adapter(adapter, tiny_base, tmp_path / "a.gguf", llama_cpp=FAKE_LLAMA_CPP, runner=runner)


def test_verify_can_be_skipped(adapter: Path, tiny_base: Path, tmp_path: Path) -> None:
    runner = _runner_writing(PAIR, alpha=None)
    res = convert_adapter(
        adapter, tiny_base, tmp_path / "a.gguf", llama_cpp=FAKE_LLAMA_CPP, runner=runner, verify=False
    )
    assert res.summary is None and res.gguf_path.is_file()


# ---------------------------------------------------------------------------
# Real llama.cpp (OT_LLAMA_CPP_DIR)
# ---------------------------------------------------------------------------


def _patched_copy(root: Path, dest: Path) -> Path:
    """Converter sources from ``root`` with the trainer's patch applied (or already present)."""
    dest.mkdir(parents=True, exist_ok=True)
    for name in ("convert_lora_to_gguf.py", "convert_hf_to_gguf.py"):
        if (root / name).is_file():
            shutil.copy2(root / name, dest / name)
    for name in ("conversion", "gguf-py"):
        if (root / name).is_dir():
            shutil.copytree(root / name, dest / name, ignore=shutil.ignore_patterns("__pycache__"))
    patched = dest / "convert_lora_to_gguf.py"  # carries the patch marker
    if "opentruffle patch" in patched.read_text():  # a checkout from the trainer image is already patched
        return dest
    patch = shutil.which("patch")
    if patch is None:
        if os.environ.get("CI"):
            pytest.fail("the patch tool is not installed")
        pytest.skip("the patch tool is not installed")
    subprocess.run([patch, "-p1", "--forward", "--batch", "-i", str(PATCH)], cwd=dest, check=True, capture_output=True)
    assert "opentruffle patch" in patched.read_text()
    return dest


def _tensors(path: Path) -> dict[str, np.ndarray]:
    from gguf import GGUFReader

    return {t.name: np.asarray(t.data, dtype=np.float32) for t in GGUFReader(str(path)).tensors}


def _delta(weights: dict[str, torch.Tensor], module: str) -> np.ndarray:
    a = weights[f"base_model.model.{module}.lora_A.weight"].double().numpy()
    b = weights[f"base_model.model.{module}.lora_B.weight"].double().numpy()
    return (ALPHA / R) * b @ a


def _gguf_delta(t: dict[str, np.ndarray], name: str, alpha: float) -> np.ndarray:
    a = t[f"{name}.lora_a"].astype(np.float64)
    b = t[f"{name}.lora_b"].astype(np.float64)
    # llama.cpp scales every adapter tensor by alpha / rank with rank = lora_b's inner dimension.
    return (alpha / b.shape[1]) * b @ a


@pytest.mark.llamacpp
def test_real_converter_on_qwen35moe(adapter: Path, tiny_base: Path, tmp_path: Path, real_llama_cpp: Path) -> None:
    from safetensors.torch import load_file

    root = real_llama_cpp
    res = convert_adapter(adapter, tiny_base, tmp_path / "a.gguf", expected_alpha=ALPHA, llama_cpp=root, outtype="f32")
    assert res.summary is not None
    assert res.summary.architecture == "qwen35moe"
    assert res.summary.lora_pairs > 0
    assert not any("exp" in n and "shexp" not in n for n in res.summary.tensor_names)
    weights = load_file(str(adapter / "adapter_model.safetensors"))
    t = _tensors(res.gguf_path)
    np.testing.assert_allclose(
        _gguf_delta(t, "blk.3.attn_output.weight", ALPHA),
        _delta(weights, "model.layers.3.self_attn.o_proj"),
        rtol=1e-4,
        atol=1e-6,
    )


@pytest.mark.llamacpp
def test_patched_converter_merges_lora_of_shared_input_projections(tmp_path: Path, real_llama_cpp: Path) -> None:
    """Qwen3.5 dense / Qwen4 GGUFs fuse in_proj_qkv+in_proj_z and in_proj_b+in_proj_a; the adapter must too."""
    from safetensors.torch import load_file

    conv = _patched_copy(real_llama_cpp, tmp_path / "llama.cpp")
    base = tmp_path / "dense"
    # Equal key/value head counts keep the converter's V-head reordering an identity.
    heads = {"linear_num_value_heads": TINY_CONFIG["linear_num_key_heads"]}
    save_tiny_base(base, dense=True, **heads)
    out = tmp_path / "adapter"
    make_adapter(base, out, seed=1)
    weights = load_file(str(out / "adapter_model.safetensors"))
    res = convert_adapter(out, base, tmp_path / "a.gguf", expected_alpha=ALPHA, llama_cpp=conv, outtype="f32")
    assert res.summary is not None and res.summary.architecture == "qwen35"
    t = _tensors(res.gguf_path)
    assert "blk.0.attn_qkv_gate.weight.lora_a" in t
    assert t["blk.0.attn_qkv_gate.weight.lora_a"].shape == (2 * R, TINY_CONFIG["hidden_size"])
    for merged, parts in (
        ("attn_qkv_gate", ("in_proj_qkv", "in_proj_z")),
        ("ssm_beta_alpha", ("in_proj_b", "in_proj_a")),
    ):
        want = np.concatenate([_delta(weights, f"model.layers.0.linear_attn.{p}") for p in parts], axis=0)
        np.testing.assert_allclose(_gguf_delta(t, f"blk.0.{merged}.weight", ALPHA), want, rtol=1e-4, atol=1e-6)


def test_patch_file_targets_the_converter() -> None:
    text = PATCH.read_text()
    assert text.startswith("--- a/conversion/qwen.py")
    assert "get_lora_A_B" in text
