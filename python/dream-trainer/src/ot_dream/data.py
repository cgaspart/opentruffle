"""Dataset rendering and tokenisation (spec §4.7.2 step 7, §4.7.4 steps 2-3).

Every prompt is rendered with the base model's own chat template together with the record's
``tools`` and ``chat_template_kwargs``, so the token sequence matches what llama-server fed the
model. The scored turn (the recorded completion, a gold/authored target, ...) is appended as the
final message and located by character span, then mapped to tokens through the fast tokenizer's
offset mapping. Context is left-truncated to ``max_seq_len``; the scored span is always kept.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from typing import Any

from .config import (
    AnchorRecord,
    AssistantChatMessage,
    ImagePart,
    LessonRecord,
    PersonalizationRecord,
    SystemChatMessage,
    TextPart,
    ToolChatMessage,
    ToolSpec,
    UserChatMessage,
)

log = logging.getLogger("ot_dream.data")

#: Images are not trained (the vision tower is frozen and the trainer is text-only); image parts
#: are rendered as this marker so the surrounding text keeps its shape.
IMAGE_PLACEHOLDER = "[image]"

#: Share of ``user_unchanged`` anchors held out for the multi-turn chat perplexity metric (§4.7.5 #12),
#: matching the 15% lesson hold-out of §4.7.2 step 6.
HELDOUT_ANCHOR_PCT = 15

_LESSON_RE = re.compile(r"<lesson>\s*(.*?)\s*</lesson>", re.DOTALL)


class RenderError(ValueError):
    """A record could not be rendered into a scored token span."""


# ---------------------------------------------------------------------------
# Messages -> chat-template dicts
# ---------------------------------------------------------------------------


def _user_content(content: str | list[TextPart | ImagePart]) -> str:
    if isinstance(content, str):
        return content
    parts: list[str] = []
    for p in content:
        parts.append(p.text if isinstance(p, TextPart) else IMAGE_PLACEHOLDER)
    return "\n".join(parts)


def _tool_arguments(raw: str) -> Any:
    """llama-server hands templates parsed JSON arguments; keep the raw string when it is not JSON."""
    try:
        parsed = json.loads(raw)
    except (json.JSONDecodeError, TypeError):
        return raw
    return parsed if isinstance(parsed, dict) else raw


def message_to_template(
    msg: SystemChatMessage | UserChatMessage | AssistantChatMessage | ToolChatMessage,
) -> dict[str, Any]:
    if isinstance(msg, SystemChatMessage):
        return {"role": "system", "content": msg.content}
    if isinstance(msg, UserChatMessage):
        out: dict[str, Any] = {"role": "user", "content": _user_content(msg.content)}
        if msg.name is not None:
            out["name"] = msg.name
        return out
    if isinstance(msg, AssistantChatMessage):
        out = {"role": "assistant", "content": msg.content or ""}
        if msg.reasoning_content:
            out["reasoning_content"] = msg.reasoning_content
        if msg.tool_calls:
            out["tool_calls"] = [
                {
                    "id": tc.id,
                    "type": "function",
                    "function": {"name": tc.function.name, "arguments": _tool_arguments(tc.function.arguments)},
                }
                for tc in msg.tool_calls
            ]
        return out
    out = {"role": "tool", "content": msg.content, "tool_call_id": msg.tool_call_id}
    if msg.name is not None:
        out["name"] = msg.name
    return out


def messages_to_template(msgs: Iterable[Any]) -> list[dict[str, Any]]:
    return [message_to_template(m) for m in msgs]


def tools_to_template(tools: Sequence[ToolSpec]) -> list[dict[str, Any]] | None:
    if not tools:
        return None
    return [t.model_dump(mode="json") for t in tools]


# ---------------------------------------------------------------------------
# Rendering and span location
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class TokenSeq:
    """Token ids ending with the scored span: ``input_ids[span_start:]`` are the scored tokens."""

    input_ids: tuple[int, ...]
    span_start: int

    @property
    def span_len(self) -> int:
        return len(self.input_ids) - self.span_start

    @property
    def scored_ids(self) -> tuple[int, ...]:
        return self.input_ids[self.span_start :]


def render(
    tokenizer: Any,
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]] | None,
    kwargs: dict[str, Any],
    add_generation_prompt: bool,
) -> str:
    text = tokenizer.apply_chat_template(
        messages,
        tools=tools,
        add_generation_prompt=add_generation_prompt,
        tokenize=False,
        **kwargs,
    )
    if not isinstance(text, str):
        raise RenderError("chat template did not return a string")
    return text


def _common_prefix_len(a: str, b: str) -> int:
    n = min(len(a), len(b))
    i = 0
    while i < n and a[i] == b[i]:
        i += 1
    return i


def render_scored_turn(
    tokenizer: Any,
    prompt: list[dict[str, Any]],
    turn: dict[str, Any],
    tools: list[dict[str, Any]] | None,
    kwargs: dict[str, Any],
    content_only: bool = False,
) -> tuple[str, int, int]:
    """Render ``prompt + [turn]`` and return ``(text, char_start, char_end)`` of the scored turn.

    The default span is the whole turn as the model emits it after the generation prompt (content,
    reasoning, tool calls and the end-of-turn token). ``content_only`` narrows it to the turn's
    plain ``content`` string (personalization margins compare two texts in the same frame).
    """
    gen_prompt = turn["role"] == "assistant"
    prefix = render(tokenizer, prompt, tools, kwargs, add_generation_prompt=gen_prompt)
    full = render(tokenizer, [*prompt, turn], tools, kwargs, add_generation_prompt=False)
    start = _common_prefix_len(prefix, full)
    end = len(full.rstrip())
    if content_only:
        content = turn.get("content") or ""
        if not content:
            raise RenderError("content_only span requested for an empty turn")
        idx = full.rfind(content, start)
        if idx < 0:
            # Templates may strip surrounding whitespace from content.
            stripped = content.strip()
            idx = full.rfind(stripped, start) if stripped else -1
            content = stripped
        if idx < 0:
            raise RenderError("turn content not found in the rendered conversation")
        start, end = idx, idx + len(content)
    if end <= start:
        raise RenderError("scored turn rendered empty")
    return full, start, end


def _truncate_left(
    ids: list[int], span_start: int, max_len: int, keep_span_head: bool = False
) -> tuple[list[int], int]:
    """Left-truncate the context so ``ids`` fits ``max_len``; the scored span is always kept whole.

    A span that does not fit by itself raises :class:`RenderError` (§4.7.4 step 9: "completion always
    included"; a cut completion would lose its end-of-turn token and the edge mask would then hide real
    content). Evals may pass ``keep_span_head=True`` to score the head of an over-long target instead.
    """
    if len(ids) <= max_len:
        return ids, span_start
    span = len(ids) - span_start
    if span >= max_len:
        if not keep_span_head:
            raise RenderError(f"the scored span has {span} tokens and does not fit max_seq_len={max_len}")
        # Keep one context token and the head of the span.
        begin = max(span_start - 1, 0)
        kept = ids[begin : begin + max_len]
        return kept, span_start - begin
    cut = len(ids) - max_len
    return ids[cut:], span_start - cut


def tokenize_span(
    tokenizer: Any, text: str, char_start: int, char_end: int, max_len: int, keep_span_head: bool = False
) -> TokenSeq:
    """Tokenise ``text`` and return the tokens up to the end of ``[char_start, char_end)``."""
    if not getattr(tokenizer, "is_fast", False):
        raise RenderError("a fast tokenizer (offset mapping) is required")
    enc = tokenizer(text, add_special_tokens=False, return_offsets_mapping=True)
    ids: list[int] = list(enc["input_ids"])
    offsets: list[tuple[int, int]] = [tuple(o) for o in enc["offset_mapping"]]
    first = next((i for i, (s, e) in enumerate(offsets) if e > char_start and e > s), None)
    last = None
    for i in range(len(offsets) - 1, -1, -1):
        s, e = offsets[i]
        if s < char_end and e > s:
            last = i
            break
    if first is None or last is None or last < first:
        raise RenderError("scored span maps to no tokens")
    ids = ids[: last + 1]
    span_start = max(first, 1)  # the first token of a sequence has no prediction
    if span_start > last:
        raise RenderError("scored span has no predictable tokens")
    kept, start = _truncate_left(ids, span_start, max_len, keep_span_head)
    return TokenSeq(tuple(kept), start)


def encode_turn(
    tokenizer: Any,
    prompt: list[dict[str, Any]],
    turn: dict[str, Any],
    tools: list[dict[str, Any]] | None,
    kwargs: dict[str, Any],
    max_len: int,
    content_only: bool = False,
    keep_span_head: bool = False,
) -> TokenSeq:
    text, start, end = render_scored_turn(tokenizer, prompt, turn, tools, kwargs, content_only=content_only)
    return tokenize_span(tokenizer, text, start, end, max_len, keep_span_head)


def encode_text(tokenizer: Any, text: str, max_len: int) -> TokenSeq:
    """Raw text, every token after the first scored; long texts keep their head."""
    ids = list(tokenizer(text, add_special_tokens=True)["input_ids"])[:max_len]
    if len(ids) < 2:
        raise RenderError("text has fewer than two tokens")
    return TokenSeq(tuple(ids), 1)


def encode_text_completion(
    tokenizer: Any, prompt: str, target: str, max_len: int, keep_span_head: bool = False
) -> TokenSeq:
    """Raw ``prompt + target`` (no chat template), with ``target`` scored."""
    if not target:
        raise RenderError("empty target")
    return tokenize_span(tokenizer, prompt + target, len(prompt), len(prompt) + len(target), max_len, keep_span_head)


# ---------------------------------------------------------------------------
# Examples
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class LessonExample:
    id: str
    lesson_id: str
    category: str
    student: TokenSeq
    teacher: TokenSeq


@dataclass(frozen=True)
class AnchorExample:
    id: str
    source: str
    seq: TokenSeq


@dataclass(frozen=True)
class PersonalizationExample:
    id: str
    kind: str
    target: TokenSeq
    contrast: TokenSeq


@dataclass
class PreparedData:
    """Tokenised training and eval material.

    Held-out lesson records (``split='heldout'``) are not tokenised: the trainer never distils on them,
    and the held-out signal the gate uses comes from the personalization records the orchestrator
    exports for the held-out lessons (§4.7.2 step 7, §4.7.5). They are only counted.
    """

    train_lessons: list[LessonExample] = field(default_factory=list)
    heldout_lesson_records: int = 0
    anchors: list[AnchorExample] = field(default_factory=list)
    heldout_chat: list[AnchorExample] = field(default_factory=list)
    personalization: list[PersonalizationExample] = field(default_factory=list)
    skipped: list[tuple[str, str]] = field(default_factory=list)

    @property
    def scored_tokens(self) -> int:
        """Completion tokens of the training lessons (before the edge mask)."""
        return sum(ex.student.span_len for ex in self.train_lessons)

    @property
    def max_train_tokens(self) -> int:
        """Longest training sequence (student or teacher side), in tokens."""
        return max((max(len(ex.student.input_ids), len(ex.teacher.input_ids)) for ex in self.train_lessons), default=0)


def is_heldout_anchor(record_id: str) -> bool:
    digest = hashlib.sha1(record_id.encode("utf-8")).digest()
    return int.from_bytes(digest[:4], "big") % 100 < HELDOUT_ANCHOR_PCT


def _encode_lesson(rec: LessonRecord, tokenizer: Any, max_len: int, edge_mask: int) -> LessonExample:
    tools = tools_to_template(rec.tools)
    completion = message_to_template(rec.completion)
    student = encode_turn(
        tokenizer, messages_to_template(rec.student_prompt), completion, tools, rec.chat_template_kwargs, max_len
    )
    teacher = encode_turn(
        tokenizer, messages_to_template(rec.teacher_prompt), completion, tools, rec.chat_template_kwargs, max_len
    )
    if student.scored_ids != teacher.scored_ids:
        raise RenderError("completion tokenises differently under the student and teacher prompts")
    if student.span_len <= 2 * edge_mask:
        raise RenderError(f"completion has {student.span_len} tokens, needs more than {2 * edge_mask}")
    return LessonExample(rec.id, rec.lesson_id, rec.category, student, teacher)


def _encode_anchor(rec: AnchorRecord, tokenizer: Any, max_len: int, edge_mask: int) -> AnchorExample:
    seq = encode_turn(
        tokenizer,
        messages_to_template(rec.prompt),
        message_to_template(rec.completion),
        tools_to_template(rec.tools),
        rec.chat_template_kwargs,
        max_len,
    )
    if seq.span_len <= 2 * edge_mask:
        raise RenderError(f"completion has {seq.span_len} tokens, needs more than {2 * edge_mask}")
    return AnchorExample(rec.id, rec.source, seq)


def _encode_personalization(rec: PersonalizationRecord, tokenizer: Any, max_len: int) -> PersonalizationExample:
    prompt = messages_to_template(rec.prompt)
    tools = tools_to_template(rec.tools)
    target = encode_turn(
        tokenizer,
        prompt,
        {"role": rec.target_role, "content": rec.target},
        tools,
        rec.chat_template_kwargs,
        max_len,
        content_only=True,
    )
    contrast = encode_turn(
        tokenizer,
        prompt,
        {"role": rec.target_role, "content": rec.contrast},
        tools,
        rec.chat_template_kwargs,
        max_len,
        content_only=True,
    )
    return PersonalizationExample(rec.id, rec.kind, target, contrast)


def prepare(
    records: Iterable[LessonRecord | AnchorRecord | PersonalizationRecord],
    tokenizer: Any,
    max_len: int,
    edge_mask: int,
) -> PreparedData:
    """Render and tokenise every record; records that cannot be scored are skipped with a reason."""
    out = PreparedData()
    for rec in records:
        try:
            if isinstance(rec, LessonRecord):
                if rec.split != "train":
                    out.heldout_lesson_records += 1
                    continue
                out.train_lessons.append(_encode_lesson(rec, tokenizer, max_len, edge_mask))
            elif isinstance(rec, AnchorRecord):
                an = _encode_anchor(rec, tokenizer, max_len, edge_mask)
                if rec.source == "user_unchanged" and is_heldout_anchor(rec.id):
                    out.heldout_chat.append(an)
                else:
                    out.anchors.append(an)
            else:
                out.personalization.append(_encode_personalization(rec, tokenizer, max_len))
        except RenderError as e:
            log.warning("skipping record %s: %s", rec.id, e)
            out.skipped.append((rec.id, str(e)))
    return out


def lesson_text(rec: LessonRecord) -> str | None:
    """The lesson the datagen agent inserted into the teacher's system section (``<lesson>`` block)."""
    for msg in rec.teacher_prompt:
        if isinstance(msg, SystemChatMessage):
            m = _LESSON_RE.search(msg.content)
            if m:
                return m.group(1)
    return None


def lessons_manifest(records: Iterable[LessonRecord | AnchorRecord | PersonalizationRecord]) -> list[dict[str, Any]]:
    """One entry per distinct lesson in the dataset, for ``adapters/<id>/lessons.jsonl``."""
    seen: dict[str, dict[str, Any]] = {}
    for rec in records:
        if not isinstance(rec, LessonRecord):
            continue
        entry = seen.get(rec.lesson_id)
        if entry is None:
            entry = {
                "lesson_id": rec.lesson_id,
                "category": rec.category,
                "split": rec.split,
                "text": lesson_text(rec),
                "moments": [],
            }
            seen[rec.lesson_id] = entry
        entry["moments"].append(rec.moment_node_id)
    return list(seen.values())
