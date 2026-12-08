"""Loss maths (spec §4.7.4): closed-form cases, a naive reference implementation and golden values."""

from __future__ import annotations

import math

import pytest
import torch

from ot_dream.loss import (
    LN2,
    OTHER_MIN_LOGP,
    LossParams,
    TauState,
    anchor_loss,
    distill_loss,
    edge_mask,
    future_mean,
    future_weights,
    js_div,
    kl_div,
    log1mexp,
    masked_disagreement,
    select_tokens,
    student_support,
    topk_with_other,
    with_other,
)

# ---------------------------------------------------------------------------
# Closed-form building blocks
# ---------------------------------------------------------------------------


def test_log1mexp_matches_closed_form_and_floors() -> None:
    x = torch.tensor([math.log(0.25), math.log(0.5), math.log(0.999), -30.0])
    expected = torch.tensor([math.log(0.75), math.log(0.5), math.log(0.001), math.log1p(-math.exp(-30.0))])
    torch.testing.assert_close(log1mexp(x), expected, rtol=1e-5, atol=1e-6)
    assert log1mexp(torch.tensor([0.0])).item() == pytest.approx(OTHER_MIN_LOGP)


def test_support_with_other_bucket_sums_to_one() -> None:
    logits = torch.tensor([[2.0, 1.0, 0.0, -1.0, -3.0]])
    idx = torch.tensor([[0, 2]])
    sup = student_support(logits, idx).exp()
    p = torch.softmax(logits, -1)
    torch.testing.assert_close(sup[0, :2], p[0, [0, 2]])
    assert sup.sum().item() == pytest.approx(1.0, abs=1e-6)
    assert sup[0, 2].item() == pytest.approx(1 - p[0, 0].item() - p[0, 2].item(), abs=1e-6)


def test_kl_and_js_closed_form() -> None:
    # Student [1/3, 2/3], teacher [1/2, 1/2] on a top-1 + other support.
    ps, pt = [1 / 3, 2 / 3], [1 / 2, 1 / 2]
    lps, lpt = torch.log(torch.tensor([ps])), torch.log(torch.tensor([pt]))
    kl_rev = sum(a * math.log(a / b) for a, b in zip(ps, pt, strict=True))
    kl_fwd = sum(b * math.log(b / a) for a, b in zip(ps, pt, strict=True))
    m = [(a + b) / 2 for a, b in zip(ps, pt, strict=True)]
    js = 0.5 * sum(a * math.log(a / c) for a, c in zip(ps, m, strict=True)) + 0.5 * sum(
        b * math.log(b / c) for b, c in zip(pt, m, strict=True)
    )
    assert kl_div(lps, lpt).item() == pytest.approx(kl_rev, abs=1e-7)
    assert kl_div(lpt, lps).item() == pytest.approx(kl_fwd, abs=1e-7)
    assert js_div(lps, lpt).item() == pytest.approx(js, abs=1e-7)
    # JS is symmetric and bounded by ln 2.
    assert js_div(lpt, lps).item() == pytest.approx(js, abs=1e-7)
    disjoint = torch.log(torch.tensor([[1.0 - 1e-12, 1e-12]])), torch.log(torch.tensor([[1e-12, 1.0 - 1e-12]]))
    assert js_div(*disjoint).item() == pytest.approx(LN2, abs=1e-6)


def test_edge_mask_excludes_first_and_last_four() -> None:
    assert edge_mask(10, 4).tolist() == [False] * 4 + [True, True] + [False] * 4
    assert not edge_mask(8, 4).any()
    assert edge_mask(3, 0).all()


def test_future_mean_window_and_tail() -> None:
    d = torch.tensor([1.0, 2.0, 3.0, 4.0])
    assert future_mean(d, 2).tolist() == [2.5, 3.5, 4.0, 0.0]
    assert future_mean(d, 16).tolist() == [3.0, 3.5, 4.0, 0.0]


def test_future_weights_normalised_over_mask() -> None:
    d = torch.tensor([0.0, 1.0, 0.0, 1.0, 0.0, 0.0])
    mask = torch.tensor([False, True, True, True, True, False])
    w = future_weights(d, mask, beta=2.0, window=2)
    raw = 1 + 2 * future_mean(d, 2)
    expected = torch.where(mask, raw / raw[mask].mean(), torch.zeros_like(raw))
    torch.testing.assert_close(w, expected)
    assert w[mask].mean().item() == pytest.approx(1.0)
    assert w[~mask].abs().sum().item() == 0.0


def test_select_tokens_top_ten_percent_plus_random_five() -> None:
    score = torch.arange(40, dtype=torch.float32)
    mask = torch.ones(40, dtype=torch.bool)
    mask[:4] = False
    mask[-4:] = False  # 32 masked-in tokens
    g = torch.Generator().manual_seed(0)
    sel = select_tokens(score, mask, 0.1, 0.05, g)
    # ceil(3.2) = 4 top tokens (highest scores inside the mask) + round(1.6) = 2 random ones.
    assert sel.sum().item() == 6
    assert sel[[32, 33, 34, 35]].all()
    assert not sel[~mask].any()
    # Deterministic for a seed.
    again = select_tokens(score, mask, 0.1, 0.05, torch.Generator().manual_seed(0))
    assert torch.equal(sel, again)


def test_select_tokens_keeps_at_least_one() -> None:
    sel = select_tokens(torch.tensor([0.1, 0.9, 0.2]), torch.ones(3, dtype=torch.bool), 0.1, 0.0)
    assert sel.tolist() == [False, True, False]
    assert not select_tokens(torch.zeros(3), torch.zeros(3, dtype=torch.bool), 0.1, 0.05).any()


def test_tau_is_median_of_step_zero_then_frozen() -> None:
    tau = TauState()
    assert tau.observe(torch.tensor([1.0, 2.0, 3.0])) == pytest.approx(2.0)
    assert tau.observe(torch.tensor([4.0])) == pytest.approx(2.5)
    tau.freeze()
    assert tau.observe(torch.tensor([100.0])) == pytest.approx(2.5)
    assert TauState(0.7).observe(torch.tensor([5.0])) == pytest.approx(0.7)


def test_tau_calibration_freezes_on_finite_values() -> None:
    tau = TauState()
    assert tau.calibrate([torch.tensor([1.0, float("nan")]), torch.tensor([3.0, 2.0, float("inf")])]) == 2.0
    assert tau.frozen and tau.observe(torch.tensor([50.0])) == 2.0
    with pytest.raises(ValueError, match="no finite"):
        TauState().calibrate([torch.tensor([float("nan")])])
    with pytest.raises(ValueError, match="no finite"):
        TauState().calibrate([])
    with pytest.raises(ValueError, match="before any disagreement"):
        TauState().freeze()  # an anchor-only step 0 must not freeze τ at a placeholder


def test_masked_disagreement_matches_the_loss() -> None:
    gen = torch.Generator().manual_seed(4)
    t, v, k = 12, 40, 6
    student = torch.randn(t, v, generator=gen)
    t_idx, t_logp, t_other = topk_with_other(torch.randn(t, v, generator=gen), k)
    d = masked_disagreement(student, t_idx, t_logp, t_other, edge=2)
    assert d.shape == (t - 4,) and torch.all(d >= 0) and torch.all(d <= LN2 + 1e-6)
    tau = TauState()
    tau.calibrate([d])
    out = distill_loss(student, t_idx, t_logp, t_other, tau, LossParams(edge_mask=2), gen)
    assert tau.tau == pytest.approx(float(torch.quantile(d, 0.5)))
    torch.testing.assert_close(out.d[out.mask], d)  # the same d the loss uses
    assert torch.isfinite(out.loss)


def test_topk_with_other_is_a_distribution() -> None:
    logits = torch.randn(5, 30, generator=torch.Generator().manual_seed(1))
    idx, logp, other = topk_with_other(logits, 4)
    full = torch.log_softmax(logits, -1)
    torch.testing.assert_close(logp, full.gather(-1, idx))
    total = logp.exp().sum(-1) + other.exp()
    torch.testing.assert_close(total, torch.ones(5), atol=1e-6, rtol=0)
    assert torch.all(logp[:, :-1] >= logp[:, 1:])


# ---------------------------------------------------------------------------
# Full objective vs a naive reference, plus golden values
# ---------------------------------------------------------------------------


def reference_loss(student_logits, t_idx, t_logp, t_other, tau, p: LossParams, selected):
    """Loop-by-loop transcription of §4.7.4 steps 3-7 (selection injected)."""
    T = student_logits.shape[0]
    d, kl_r, kl_f = [], [], []
    for t in range(T):
        ls = torch.log_softmax(student_logits[t].double(), -1)
        ps_k = [math.exp(ls[i].item()) for i in t_idx[t].tolist()]
        ps = [*ps_k, max(1 - sum(ps_k), 1e-10)]
        pt_k = [math.exp(v) for v in t_logp[t].tolist()]
        pt = [*pt_k, max(math.exp(t_other[t].item()), 1e-10)]
        m = [(a + b) / 2 for a, b in zip(ps, pt, strict=True)]
        js = 0.5 * sum(a * math.log(a / c) for a, c in zip(ps, m, strict=True)) + 0.5 * sum(
            b * math.log(b / c) for b, c in zip(pt, m, strict=True)
        )
        d.append(js)
        kl_r.append(sum(a * math.log(a / b) for a, b in zip(ps, pt, strict=True)))
        kl_f.append(sum(b * math.log(b / a) for a, b in zip(ps, pt, strict=True)))
    lo, hi = p.edge_mask, T - p.edge_mask
    w = []
    for t in range(T):
        fut = d[t + 1 : t + 1 + p.future_window]
        w.append(1 + p.beta * (sum(fut) / len(fut) if fut else 0.0))
    mean_w = sum(w[lo:hi]) / (hi - lo)
    total, n = 0.0, 0
    for t in range(lo, hi):
        if not selected[t]:
            continue
        a = 1 / (1 + math.exp(-p.gamma * (tau - d[t])))
        total += (w[t] / mean_w) * (a * kl_r[t] + (1 - a) * kl_f[t])
        n += 1
    return total / n, d


def _case(seed: int = 7, T: int = 24, V: int = 40, k: int = 6):
    g = torch.Generator().manual_seed(seed)
    student = torch.randn(T, V, generator=g) * 2
    teacher_logits = student + torch.randn(T, V, generator=g) * 1.5
    t_idx, t_logp, t_other = topk_with_other(teacher_logits, k)
    return student, t_idx, t_logp, t_other


def test_distill_loss_matches_reference() -> None:
    student, t_idx, t_logp, t_other = _case()
    params = LossParams(signal_top_frac=0.25, random_frac=0.1)
    tau = TauState()
    out = distill_loss(student, t_idx, t_logp, t_other, tau, params, torch.Generator().manual_seed(3))
    ref, d_ref = reference_loss(student, t_idx, t_logp, t_other, tau.tau, params, out.selected.tolist())
    assert out.loss.item() == pytest.approx(ref, rel=1e-5)
    torch.testing.assert_close(out.d.double(), torch.tensor(d_ref, dtype=torch.float64), rtol=1e-4, atol=1e-7)
    masked = out.d[out.mask]
    assert tau.tau == pytest.approx(torch.quantile(masked, 0.5).item())
    # The top-scoring masked token by w·d is always selected.
    score = (out.weights * out.d).masked_fill(~out.mask, -1)
    assert out.selected[int(score.argmax())]


# T=24, edge 4 -> 16 masked tokens -> ceil(1.6)=2 top + round(0.8)=1 random = 3 selected.
# Cross-checked against ``reference_loss`` by test_distill_loss_matches_reference.
GOLDEN = {
    "loss": 0.8139448165893555,
    "tau": 0.11266940832138062,
    "n_selected": 3,
    "d_sum": 2.7474803924560547,
}


def test_distill_loss_golden_values() -> None:
    """Pinned outputs for a fixed seed: any change to the objective must update these on purpose."""
    student, t_idx, t_logp, t_other = _case()
    tau = TauState()
    out = distill_loss(student, t_idx, t_logp, t_other, tau, LossParams(), torch.Generator().manual_seed(3))
    got = {
        "loss": out.loss.item(),
        "tau": tau.tau,
        "n_selected": out.n_selected,
        "d_sum": out.d.sum().item(),
    }
    assert got["n_selected"] == GOLDEN["n_selected"]
    for key in ("loss", "tau", "d_sum"):
        assert got[key] == pytest.approx(GOLDEN[key], rel=1e-5), (key, got)


def test_identical_student_and_teacher_give_zero_loss() -> None:
    student, _, _, _ = _case()
    t_idx, t_logp, t_other = topk_with_other(student, 6)
    out = distill_loss(student, t_idx, t_logp, t_other, TauState(), LossParams())
    assert out.loss.item() == pytest.approx(0.0, abs=1e-6)
    assert out.d.abs().max().item() < 1e-6


def test_alpha_leans_reverse_below_tau_and_forward_above() -> None:
    student, t_idx, t_logp, t_other = _case()
    tau = TauState()
    out = distill_loss(student, t_idx, t_logp, t_other, tau, LossParams())
    below = out.d < tau.tau
    assert (out.alpha[below] > 0.5).all()
    assert (out.alpha[~below] <= 0.5).all()


def test_gradient_flows_only_through_selected_student_tokens() -> None:
    student, t_idx, t_logp, t_other = _case()
    student.requires_grad_(True)
    out = distill_loss(student, t_idx, t_logp, t_other, TauState(), LossParams())
    out.loss.backward()
    assert student.grad is not None
    row_has_grad = student.grad.abs().sum(-1) > 0
    assert torch.equal(row_has_grad, out.selected)


def test_short_completion_contributes_nothing_but_stays_differentiable() -> None:
    student, t_idx, t_logp, t_other = _case(T=8)
    student.requires_grad_(True)
    out = distill_loss(student, t_idx, t_logp, t_other, TauState(), LossParams())
    assert out.n_selected == 0
    assert out.loss.item() == 0.0
    out.loss.backward()


def test_anchor_loss_is_kl_student_to_base() -> None:
    s = torch.tensor([[0.0, 0.0]] * 10)
    b = torch.tensor([[math.log(3.0), 0.0]] * 10)  # base [3/4, 1/4]
    expected = 0.5 * math.log(0.5 / 0.75) + 0.5 * math.log(0.5 / 0.25)
    assert anchor_loss(s, b, edge=4).item() == pytest.approx(expected, rel=1e-6)
    assert anchor_loss(s, s, edge=4).item() == pytest.approx(0.0, abs=1e-7)
    # Chunked anchor_loss matches unchunked exactly across chunk boundaries.
    assert anchor_loss(s, b, edge=4, chunk_size=1).item() == pytest.approx(expected, rel=1e-6)
    assert anchor_loss(s[:8], b[:8], edge=4).item() == 0.0


def test_confident_tokens_never_produce_nan_gradients() -> None:
    """CR-3 regression: near-1.0 top-k probability must never yield NaN in log1mexp/student_support autograd."""
    torch.manual_seed(0)
    # Extreme peak logits where sum(exp(topk_logp)) rounds to 1.0 in fp32.
    student = torch.zeros(30, 64, requires_grad=True)
    with torch.no_grad():
        student[:, 0] = 25.0
        student[10:20, 1] = 20.0
    teacher = torch.zeros(30, 64)
    teacher[:, 1] = 15.0
    t_idx, t_logp, t_other = topk_with_other(teacher, 8)
    out = distill_loss(student, t_idx, t_logp, t_other, TauState(), LossParams())
    assert torch.isfinite(out.loss)
    out.loss.backward()
    assert student.grad is not None
    assert torch.isfinite(student.grad).all()

    x = torch.tensor([-1e-12, -1e-9, -1e-7, -0.5, -1.0, -50.0], requires_grad=True)
    y = log1mexp(x).sum()
    assert torch.isfinite(y)
    y.backward()
    assert x.grad is not None and torch.isfinite(x.grad).all()


def test_with_other_matches_teacher_support() -> None:
    logp = torch.log(torch.tensor([[0.5, 0.25]]))
    sup = with_other(logp).exp()
    torch.testing.assert_close(sup, torch.tensor([[0.5, 0.25, 0.25]]))
