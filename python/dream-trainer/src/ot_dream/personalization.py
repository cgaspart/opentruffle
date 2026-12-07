"""Personalization metrics on held-out items (spec §4.7.5 "Personalization", §4.7.2 step 7).

* ``gold_ppl``: perplexity of the user-edited or approved final version (``kind=gold``, assistant).
* ``preference_margin``: mean per-token ``log p(gold) − log p(original)`` in nats/token.
* ``authorship_margin``: mean per-token ``log p(user's real message) − log p(generic rewrite)``
  (``kind=authored``, user turn).

They reuse the likelihood-eval machinery: each metric is an :class:`EvalTask` whose units carry the
target (and contrast) token spans, scored on candidate and best and compared by paired bootstrap.
"""

from __future__ import annotations

from collections.abc import Sequence

import numpy as np

from .data import PersonalizationExample
from .evals_likelihood import EvalTask, Unit

GOLD_PPL = "gold_ppl"
PREFERENCE_MARGIN = "preference_margin"
AUTHORSHIP_MARGIN = "authorship_margin"
METRICS = (GOLD_PPL, PREFERENCE_MARGIN, AUTHORSHIP_MARGIN)


def build_personalization_tasks(examples: Sequence[PersonalizationExample]) -> list[EvalTask]:
    """Tasks for the metrics that have items; a metric without items is omitted."""
    gold = [ex for ex in examples if ex.kind == "gold"]
    authored = [ex for ex in examples if ex.kind == "authored"]
    tasks: list[EvalTask] = []
    if gold:
        t = EvalTask(GOLD_PPL, "personalization", "completion", "ppl", higher_is_better=False)
        t.units = [Unit(ex.id, (ex.target,)) for ex in gold]
        tasks.append(t)
        m = EvalTask(PREFERENCE_MARGIN, "personalization", "pair", "margin", higher_is_better=True)
        m.units = [Unit(ex.id, (ex.target, ex.contrast)) for ex in gold]
        tasks.append(m)
    if authored:
        a = EvalTask(AUTHORSHIP_MARGIN, "personalization", "pair", "margin", higher_is_better=True)
        a.units = [Unit(ex.id, (ex.target, ex.contrast)) for ex in authored]
        tasks.append(a)
    return tasks


def margin(target_logprobs: np.ndarray, contrast_logprobs: np.ndarray) -> float:
    """Per-token log-likelihood margin in nats/token (the ``pair`` reduction of the eval tasks)."""
    return float(target_logprobs.mean() - contrast_logprobs.mean())
