"""Self-distillation objective (spec §4.7.4).

Per completion token ``t`` of a lesson example:

1. The teacher distribution ``p_t`` is the cached top-k (k=64) of the lesson-conditioned teacher plus
   an "other" bucket holding the remaining mass. The student ``p_s`` is projected onto the same
   ``k+1`` support: its probabilities at the teacher's top-k ids plus its own remaining mass.
2. Token mask: completion tokens except the first and last ``edge_mask`` (end-of-text collapse guard).
3. Disagreement ``d_t = JS(p_s, p_t)``.
4. ``α_t = sigmoid(γ·(τ − d_t))`` with ``τ`` the median of ``d`` at step 0, and
   ``L_t = α_t·KL(p_s‖p_t) + (1 − α_t)·KL(p_t‖p_s)``: reverse (mode-seeking) KL on small
   disagreements, forward (covering) KL on large ones.
5. Future weighting ``w_t = 1 + β·mean(d_{t+1..t+W})`` (W=16, β=2), normalised to mean 1 over the
   mask (FIPO).
6. Signal focus: keep the top 10% of masked tokens by ``w_t·d_t`` plus a random 5% of the rest.

The sequence loss is ``Σ_selected w_t·L_t / |selected|``. ``d``, ``α`` and ``w`` are weights and
carry no gradient. Anchor replay batches use ``KL(p_s‖p_base)`` over the full vocabulary.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import torch
import torch.nn.functional as F

LN2 = math.log(2.0)
#: Floor on the "other" bucket probability: when the top-k holds (numerically) all of the mass,
#: log(1 - Σp) would be -inf; flooring at ~1e-10 keeps every KL finite with negligible bias.
OTHER_MIN_LOGP = math.log(1e-10)


@dataclass(frozen=True)
class LossParams:
    gamma: float = 8.0
    beta: float = 2.0
    future_window: int = 16
    edge_mask: int = 4
    signal_top_frac: float = 0.1
    random_frac: float = 0.05


@dataclass
class DistillOutput:
    loss: torch.Tensor
    d: torch.Tensor  # [T] detached JS disagreement
    alpha: torch.Tensor  # [T] detached
    weights: torch.Tensor  # [T] detached, normalised over the mask (0 outside it)
    mask: torch.Tensor  # [T] bool, edge mask
    selected: torch.Tensor  # [T] bool
    kl_reverse: torch.Tensor  # [T] detached KL(p_s‖p_t)
    kl_forward: torch.Tensor  # [T] detached KL(p_t‖p_s)

    @property
    def n_selected(self) -> int:
        return int(self.selected.sum().item())


def log1mexp(x: torch.Tensor) -> torch.Tensor:
    """``log(1 - exp(x))`` for ``x <= 0``, stable in both value and autograd at both ends."""
    # Double-where prevents NaN gradients from the inactive log1p(-exp(x)) branch when exp(x) -> 1.0 in fp32.
    x = torch.clamp(x, max=-1e-10)
    is_near_zero = x > -LN2
    x_hi = torch.where(is_near_zero, x, torch.full_like(x, -LN2))
    x_lo = torch.where(is_near_zero, torch.full_like(x, -LN2), x)
    out = torch.where(is_near_zero, torch.log((-torch.expm1(x_hi)).clamp(min=1e-30)), torch.log1p(-torch.exp(x_lo)))
    return torch.clamp(out, min=OTHER_MIN_LOGP)


def with_other(topk_logp: torch.Tensor) -> torch.Tensor:
    """``[..., k]`` log-probs → ``[..., k+1]`` with the remaining-mass bucket appended."""
    other = log1mexp(torch.logsumexp(topk_logp, dim=-1))
    return torch.cat([topk_logp, other.unsqueeze(-1)], dim=-1)


def teacher_support(topk_logp: torch.Tensor, other_logp: torch.Tensor) -> torch.Tensor:
    other = torch.clamp(other_logp, min=OTHER_MIN_LOGP)
    return torch.cat([topk_logp, other.unsqueeze(-1)], dim=-1)


def student_support(student_logits: torch.Tensor, topk_idx: torch.Tensor) -> torch.Tensor:
    """Student log-probs on the teacher's top-k ids plus the student's own remaining mass.

    Computes the remaining-mass bucket directly via masked logsumexp over the non-top-k logits so
    confident tokens never suffer fp32 catastrophic cancellation or NaN autograd in ``log(1 - exp(x))``.
    """
    logits = student_logits.float()
    idx = topk_idx.long()
    lse = torch.logsumexp(logits, dim=-1, keepdim=True)
    gathered = torch.gather(logits, -1, idx) - lse
    if idx.shape[-1] >= logits.shape[-1]:
        other = torch.full(logits.shape[:-1], OTHER_MIN_LOGP, dtype=logits.dtype, device=logits.device)
    else:
        masked = logits.scatter(-1, idx, float("-inf"))
        other = torch.clamp(torch.logsumexp(masked, dim=-1) - lse.squeeze(-1), min=OTHER_MIN_LOGP)
    return torch.cat([gathered, other.unsqueeze(-1)], dim=-1)


def kl_div(logp: torch.Tensor, logq: torch.Tensor) -> torch.Tensor:
    """``KL(p‖q)`` along the last dim from log-probabilities."""
    p = logp.exp()
    return (p * (logp - logq)).sum(-1)


def js_div(logp: torch.Tensor, logq: torch.Tensor) -> torch.Tensor:
    logm = torch.logaddexp(logp, logq) - LN2
    return 0.5 * kl_div(logp, logm) + 0.5 * kl_div(logq, logm)


def edge_mask(n: int, edge: int, device: torch.device | None = None) -> torch.Tensor:
    mask = torch.zeros(n, dtype=torch.bool, device=device)
    if n > 2 * edge:
        mask[edge : n - edge] = True
    return mask


def future_mean(d: torch.Tensor, window: int) -> torch.Tensor:
    """``mean(d[t+1 .. t+window])`` clipped to the sequence (0 where no future token exists)."""
    n = d.shape[0]
    csum = torch.cat([d.new_zeros(1), torch.cumsum(d, 0)])
    idx = torch.arange(n, device=d.device)
    lo = idx + 1
    hi = torch.clamp(idx + 1 + window, max=n)
    count = (hi - lo).clamp(min=0)
    total = csum[hi] - csum[torch.clamp(lo, max=n)]
    return torch.where(count > 0, total / count.clamp(min=1), torch.zeros_like(total))


def future_weights(d: torch.Tensor, mask: torch.Tensor, beta: float, window: int) -> torch.Tensor:
    w = 1.0 + beta * future_mean(d, window)
    if mask.any():
        w = w / w[mask].mean()
    return torch.where(mask, w, torch.zeros_like(w))


def select_tokens(
    score: torch.Tensor,
    mask: torch.Tensor,
    top_frac: float,
    random_frac: float,
    generator: torch.Generator | None = None,
) -> torch.Tensor:
    """Top ``top_frac`` of masked tokens by ``score`` plus a random ``random_frac`` of the rest."""
    selected = torch.zeros_like(mask)
    idx = torch.nonzero(mask, as_tuple=False).flatten()
    n = idx.numel()
    if n == 0:
        return selected
    n_top = min(n, max(1, math.ceil(top_frac * n - 1e-9)))
    # Stable: ties keep the earlier position.
    order = torch.sort(score[idx].detach().cpu(), descending=True, stable=True).indices
    top = idx[order[:n_top].to(idx.device)]
    selected[top] = True
    rest = idx[~selected[idx]]
    n_rand = min(rest.numel(), math.floor(random_frac * n + 0.5))
    if n_rand > 0:
        perm = torch.randperm(rest.numel(), generator=generator)[:n_rand]
        selected[rest[perm.to(rest.device)]] = True
    return selected


class TauState:
    """``τ`` = median of ``d`` at step 0.

    The trainer fixes it before the first optimizer step with :meth:`calibrate` (a no-grad pass of the
    untrained candidate over step 0's lesson sequences), so every token of step 0 already uses the
    same ``τ`` and an anchor-replay first step cannot leave it unset. Without calibration
    :meth:`observe` keeps a running median until :meth:`freeze`.
    """

    def __init__(self, tau: float | None = None) -> None:
        self._values: list[torch.Tensor] = []
        self.tau = tau
        self.frozen = tau is not None

    def observe(self, d_masked: torch.Tensor) -> float:
        if self.frozen:
            assert self.tau is not None
            return self.tau
        if d_masked.numel():
            self._values.append(d_masked.detach().float().cpu())
        if self._values:
            self.tau = float(torch.quantile(torch.cat(self._values), 0.5).item())
        else:
            self.tau = 0.0
        return self.tau

    def calibrate(self, d_values: list[torch.Tensor]) -> float:
        """Set ``τ`` to the median of the masked disagreements ``d_values`` and freeze it."""
        flat = torch.cat([v.detach().float().cpu().flatten() for v in d_values]) if d_values else torch.empty(0)
        flat = flat[torch.isfinite(flat)]
        if flat.numel() == 0:
            raise ValueError("cannot calibrate τ: no finite disagreement values")
        self.tau = float(torch.quantile(flat, 0.5).item())
        self.frozen = True
        self._values.clear()
        return self.tau

    def freeze(self) -> None:
        if self.tau is None:
            raise ValueError("cannot freeze τ before any disagreement was observed")
        self.frozen = True
        self._values.clear()


def masked_disagreement(
    student_logits: torch.Tensor, topk_idx: torch.Tensor, topk_logp: torch.Tensor, other_logp: torch.Tensor, edge: int
) -> torch.Tensor:
    """``d_t = JS(p_s, p_t)`` on the edge-masked completion tokens (no grad), as :func:`distill_loss` computes it."""
    with torch.no_grad():
        device = student_logits.device
        log_ps = student_support(student_logits.detach(), topk_idx.to(device))
        log_pt = teacher_support(topk_logp.to(device).float(), other_logp.to(device).float())
        d = js_div(log_ps, log_pt)
        return d[edge_mask(d.shape[0], edge, device)]


def distill_loss(
    student_logits: torch.Tensor,
    topk_idx: torch.Tensor,
    topk_logp: torch.Tensor,
    other_logp: torch.Tensor,
    tau: TauState,
    params: LossParams,
    generator: torch.Generator | None = None,
) -> DistillOutput:
    """Loss for one sequence. ``student_logits`` is ``[T, V]`` at the positions predicting the T
    completion tokens; the teacher tensors are ``[T, k]``, ``[T, k]`` and ``[T]``."""
    if student_logits.shape[0] != topk_idx.shape[0]:
        raise ValueError(f"student has {student_logits.shape[0]} positions, teacher {topk_idx.shape[0]}")
    n = student_logits.shape[0]
    device = student_logits.device
    topk_idx_dev = topk_idx.to(device)
    log_pt = teacher_support(topk_logp.to(device).float(), other_logp.to(device).float())

    mask = edge_mask(n, params.edge_mask, device)
    # Selection and diagnostics run without autograd so unselected tokens never allocate backward
    # buffers or poison gradients.
    with torch.no_grad():
        log_ps_ng = student_support(student_logits.detach(), topk_idx_dev)
        d = js_div(log_ps_ng, log_pt)
        t = tau.observe(d[mask])
        alpha = torch.sigmoid(params.gamma * (t - d))
        w = future_weights(d, mask, params.beta, params.future_window)
        selected = select_tokens(w * d, mask, params.signal_top_frac, params.random_frac, generator)
        kl_rev_det = kl_div(log_ps_ng, log_pt)
        kl_fwd_det = kl_div(log_pt, log_ps_ng)

    n_sel = int(selected.sum().item())
    if n_sel == 0:
        loss = student_logits.sum() * 0.0
    else:
        log_ps_sel = student_support(student_logits[selected], topk_idx_dev[selected])
        log_pt_sel = log_pt[selected]
        kl_rev_sel = kl_div(log_ps_sel, log_pt_sel)
        kl_fwd_sel = kl_div(log_pt_sel, log_ps_sel)
        alpha_sel = alpha[selected]
        per_token_sel = alpha_sel * kl_rev_sel + (1.0 - alpha_sel) * kl_fwd_sel
        loss = (w[selected] * per_token_sel).sum() / n_sel
    return DistillOutput(
        loss=loss,
        d=d,
        alpha=alpha,
        weights=w,
        mask=mask,
        selected=selected,
        kl_reverse=kl_rev_det,
        kl_forward=kl_fwd_det,
    )


def anchor_loss(
    student_logits: torch.Tensor, base_logits: torch.Tensor, edge: int, chunk_size: int = 128
) -> torch.Tensor:
    """Anchor replay: mean over masked completion tokens of ``KL(p_s‖p_base)`` on the full vocabulary.

    Chunked along the sequence dimension so full-vocab fp32 log-softmax never materialises a
    multi-gigabyte ``[T, V]`` activation block on 8K sequences.
    """
    n = student_logits.shape[0]
    mask = edge_mask(n, edge, student_logits.device)
    if not mask.any():
        return student_logits.sum() * 0.0
    s_masked = student_logits[mask]
    b_masked = base_logits[mask]
    total_tokens = s_masked.shape[0]
    acc = student_logits.new_zeros((), dtype=torch.float32)
    for start in range(0, total_tokens, chunk_size):
        end = min(start + chunk_size, total_tokens)
        log_ps = F.log_softmax(s_masked[start:end].float(), dim=-1)
        with torch.no_grad():
            log_pb = F.log_softmax(b_masked[start:end].detach().float(), dim=-1)
        acc = acc + kl_div(log_ps, log_pb).sum()
    return acc / total_tokens


def topk_with_other(logits: torch.Tensor, k: int) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
    """Teacher pre-pass: top-k ids, their log-probs and the log of the remaining mass."""
    f = logits.float()
    lse = torch.logsumexp(f, dim=-1, keepdim=True)
    logp = f - lse
    k = min(k, logp.shape[-1])
    vals, idx = torch.topk(logp, k, dim=-1)
    if k >= f.shape[-1]:
        other = torch.full(f.shape[:-1], OTHER_MIN_LOGP, dtype=f.dtype, device=f.device)
    else:
        masked = f.scatter(-1, idx, float("-inf"))
        other = torch.clamp(torch.logsumexp(masked, dim=-1) - lse.squeeze(-1), min=OTHER_MIN_LOGP)
    return idx, vals, other
