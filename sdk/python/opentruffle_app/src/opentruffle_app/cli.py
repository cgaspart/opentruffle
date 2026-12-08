"""`opentruffle-app <module>[:attr] [serve|cycle|tools]` — run an app object without a __main__."""

from __future__ import annotations

import importlib
import sys

from .app import App


def load_app(spec: str) -> App:
    module_name, _, attr = spec.partition(":")
    module = importlib.import_module(module_name)
    obj = getattr(module, attr or "app", None)
    if not isinstance(obj, App):
        raise SystemExit(f"{spec}: no opentruffle_app.App named {attr or 'app'!r}")
    return obj


def main(argv: list[str] | None = None) -> None:
    args = list(sys.argv[1:] if argv is None else argv)
    if not args or args[0] in ("-h", "--help"):
        print("usage: opentruffle-app <module>[:attr] [serve|cycle|tools] [--log-level LEVEL]")
        raise SystemExit(0 if args else 2)
    load_app(args[0]).main(args[1:])


if __name__ == "__main__":
    main()
