"""``ot-dream`` command line.

    ot-dream run --config /work/config.json [--deadline <unix ms>] [--max-steps N]
    ot-dream doctor --base /base --work /work/doctor [--steps 5] [--max-seq-len N]
                    [--llama-server BIN --base-gguf FILE] [--require-serve]
    ot-dream targets --base /base [--regex PATTERN ...]
    ot-dream validate (--config FILE | --dataset FILE)

The container image has no entrypoint, so the orchestrator runs ``<image> ot-dream run ...`` exactly as
spec §4.7.3 writes it; a repeated leading ``ot-dream`` argument is tolerated for runtimes that prepend
the program name.

stdout carries only the TrainerLine JSONL protocol; logs go to stderr and ``<work>/train.log``.
Exit codes: 0 success, 1 failure (a fatal ``error`` line explains it), 143 stopped by SIGTERM or the
memory watchdog (the fatal ``error`` line says what was saved), 2 usage errors.
"""

from __future__ import annotations

import argparse
import json
import logging
import signal
import sys
from collections.abc import Callable, Sequence
from pathlib import Path
from types import FrameType
from typing import IO

from . import memory_guard
from .config import ContractError, load_config, load_dataset
from .protocol import Emitter
from .train import StopFlags

log = logging.getLogger("ot_dream")

PROG = "ot-dream"
EXIT_OK = 0
EXIT_FAIL = 1
EXIT_USAGE = 2
EXIT_SIGTERM = 143


def setup_logging(log_file: Path | None = None, level: int = logging.INFO) -> None:
    root = logging.getLogger()
    root.setLevel(level)
    for h in list(root.handlers):
        root.removeHandler(h)
    fmt = logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s")
    err = logging.StreamHandler(sys.stderr)
    err.setFormatter(fmt)
    root.addHandler(err)
    if log_file is not None:
        log_file.parent.mkdir(parents=True, exist_ok=True)
        fh = logging.FileHandler(log_file, encoding="utf-8")
        fh.setFormatter(fmt)
        root.addHandler(fh)


def install_sigterm(stop: StopFlags) -> dict[int, object]:
    """Route SIGTERM/SIGINT to a cooperative stop; returns the previous handlers.

    The memory watchdog wakes the main thread through the same handler (``stop.wake_signal``), so a
    trip during model loading aborts the load like a SIGTERM would.
    """

    def handler(signum: int, _frame: FrameType | None) -> None:
        stop.request(f"received {signal.Signals(signum).name}")

    previous: dict[int, object] = {}
    for sig in (signal.SIGTERM, signal.SIGINT):
        previous[sig] = signal.signal(sig, handler)
    stop.wake_signal = signal.SIGTERM
    return previous


def _parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog=PROG, description="opentruffle Dream trainer")
    sub = p.add_subparsers(dest="cmd", required=True)

    r = sub.add_parser("run", help="run one night: teacher, train, evals, export")
    r.add_argument("--config", required=True, type=Path)
    r.add_argument("--deadline", type=int, help="unix ms wall-clock deadline (overrides config.deadline)")
    r.add_argument("--max-steps", type=int, help="hard cap on optimizer steps")
    r.add_argument("--llama-cpp", help="llama.cpp checkout with convert_lora_to_gguf.py (default $OT_LLAMA_CPP_DIR)")

    d = sub.add_parser("doctor", help="smoke test: load, targets, 5 steps at full length, save, convert, serve")
    d.add_argument("--base", required=True)
    d.add_argument("--work", required=True)
    d.add_argument("--steps", type=int, default=5)
    d.add_argument("--max-seq-len", type=int, help="training sequence length to exercise (default: the night's 8192)")
    d.add_argument("--llama-cpp")
    d.add_argument("--llama-server", help="llama-server binary for the serve check")
    d.add_argument("--base-gguf", help="base model GGUF for the serve check")
    d.add_argument("--require-serve", action="store_true", help="fail when the serve check cannot run")

    t = sub.add_parser("targets", help="print the LoRA target modules resolved from the base model")
    t.add_argument("--base", required=True)
    t.add_argument("--regex", action="append")

    v = sub.add_parser("validate", help="validate a config.json or dataset.jsonl against the contract")
    g = v.add_mutually_exclusive_group(required=True)
    g.add_argument("--config", type=Path)
    g.add_argument("--dataset", type=Path)
    return p


def _cmd_run(args: argparse.Namespace, emitter: Emitter, stop: StopFlags) -> int:
    from .pipeline import RunOptions, run

    try:
        cfg = load_config(args.config)
    except ContractError as e:
        emitter.error(str(e))
        return EXIT_FAIL

    def go() -> object:
        setup_logging(Path(cfg.work_dir) / "train.log")
        memory_guard.configure_allocator()
        opts = RunOptions(max_steps=args.max_steps, deadline_ms=args.deadline, llama_cpp_dir=args.llama_cpp, stop=stop)
        return run(cfg, emitter, opts)

    return _guarded(go, emitter)


def _cmd_doctor(args: argparse.Namespace, emitter: Emitter, stop: StopFlags) -> int:
    from .doctor import LlamaServerSmoke, run_doctor

    server = None
    if args.llama_server or args.base_gguf:
        if not (args.llama_server and args.base_gguf):
            emitter.error("--llama-server and --base-gguf must be given together")
            return EXIT_USAGE
        server = LlamaServerSmoke(args.llama_server, args.base_gguf)

    def go() -> object:
        setup_logging(Path(args.work) / "doctor.log")
        memory_guard.configure_allocator()
        extra = {"max_seq_len": args.max_seq_len} if args.max_seq_len else {}
        return run_doctor(
            args.base,
            args.work,
            emitter,
            steps=args.steps,
            llama_cpp_dir=args.llama_cpp,
            server=server,
            require_serve=args.require_serve,
            stop=stop,
            **extra,
        )

    return _guarded(go, emitter)


def _cmd_targets(args: argparse.Namespace, out: IO[str]) -> int:
    from .modeling import UnsupportedArchitectureError, build_meta_model
    from .targets import TargetError, resolve_for_model

    try:
        # Module names only: the skeleton on the meta device, never the weights.
        model = build_meta_model(args.base)
        targets = resolve_for_model(model, args.regex)
    except (TargetError, UnsupportedArchitectureError, OSError, ValueError) as e:
        print(json.dumps({"ok": False, "error": str(e)}), file=out)
        return EXIT_FAIL
    print(json.dumps({"ok": True, "groups": targets.groups, "modules": list(targets.names)}), file=out)
    return EXIT_OK


def _cmd_validate(args: argparse.Namespace, out: IO[str]) -> int:
    try:
        if args.config is not None:
            load_config(args.config)
            print(json.dumps({"ok": True, "kind": "config"}), file=out)
        else:
            recs = load_dataset(args.dataset)
            counts: dict[str, int] = {}
            for r in recs:
                counts[r.type] = counts.get(r.type, 0) + 1
            print(json.dumps({"ok": True, "kind": "dataset", "records": counts}), file=out)
    except ContractError as e:
        print(json.dumps({"ok": False, "error": str(e)}), file=out)
        return EXIT_FAIL
    return EXIT_OK


def _guarded(fn: Callable[[], object], emitter: Emitter) -> int:
    from .teacher import Interrupted
    from .train import AbortPhase

    try:
        fn()
    except Interrupted as e:
        emitter.error(f"interrupted: {e.describe()}", fatal=True)
        return EXIT_SIGTERM
    except AbortPhase as e:  # only if the abort landed on the edge of its phase; normally converted there
        emitter.error(f"interrupted: stop requested {e.where}; nothing was saved", fatal=True)
        return EXIT_SIGTERM
    except Exception as e:
        log.exception("trainer failed")
        emitter.error(f"{type(e).__name__}: {e}", fatal=True)
        return EXIT_FAIL
    return EXIT_OK


def normalize_argv(argv: Sequence[str]) -> list[str]:
    """Drop a leading program name (``<image> ot-dream run ...`` through an entrypoint that adds it again)."""
    args = list(argv)
    while args and Path(args[0]).name == PROG:
        args = args[1:]
    return args


def main(argv: Sequence[str] | None = None, stdout: IO[str] | None = None) -> int:
    args = _parser().parse_args(normalize_argv(sys.argv[1:] if argv is None else argv))
    real_stdout = stdout if stdout is not None else sys.stdout
    setup_logging()
    if args.cmd in ("targets", "validate"):
        return _cmd_targets(args, real_stdout) if args.cmd == "targets" else _cmd_validate(args, real_stdout)
    emitter = Emitter(real_stdout)
    stop = StopFlags()
    handlers = install_sigterm(stop)
    previous = sys.stdout
    sys.stdout = sys.stderr  # stray prints from libraries must not corrupt the JSONL stream
    try:
        return _cmd_run(args, emitter, stop) if args.cmd == "run" else _cmd_doctor(args, emitter, stop)
    finally:
        sys.stdout = previous
        for sig, h in handlers.items():
            signal.signal(sig, h)  # type: ignore[arg-type]


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
