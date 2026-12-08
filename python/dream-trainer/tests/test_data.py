"""Rendering and tokenisation of dataset records (spec §4.7.2 step 7, §4.7.4 steps 2-3)."""

from __future__ import annotations

from typing import Any

import pytest

from conftest import dataset_lines
from ot_dream.config import DATASET_RECORD, AssistantChatMessage, LessonRecord, UserChatMessage
from ot_dream.data import (
    IMAGE_PLACEHOLDER,
    RenderError,
    TokenSeq,
    _truncate_left,
    encode_text,
    encode_text_completion,
    encode_turn,
    is_heldout_anchor,
    lesson_text,
    lessons_manifest,
    message_to_template,
    prepare,
    render_scored_turn,
)


@pytest.fixture(scope="module")
def records() -> list[Any]:
    return [DATASET_RECORD.validate_python(line) for line in dataset_lines()]


def test_prepare_splits_and_tokenises_every_record(records: list[Any], tokenizer: Any) -> None:
    data = prepare(records, tokenizer, max_len=1024, edge_mask=4)
    assert data.skipped == []
    assert len(data.train_lessons) == 6
    assert data.heldout_lesson_records == 2  # counted, not tokenised: never trained on
    assert len(data.personalization) == 4
    assert len(data.heldout_chat) == 2  # deterministic 15% hash slice of user_unchanged anchors
    assert len(data.anchors) == 5
    assert all(not is_heldout_anchor(a.id) or a.source == "bundled" for a in data.anchors)
    assert data.scored_tokens == sum(ex.student.span_len for ex in data.train_lessons)


def test_student_and_teacher_score_identical_completion_tokens(records: list[Any], tokenizer: Any) -> None:
    data = prepare(records, tokenizer, max_len=1024, edge_mask=4)
    for ex in data.train_lessons:
        assert ex.student.scored_ids == ex.teacher.scored_ids
        # The teacher prompt carries the lesson, so it is longer than the student's.
        assert ex.teacher.span_start > ex.student.span_start


def test_scored_span_is_the_whole_assistant_turn(records: list[Any], tokenizer: Any) -> None:
    rec = next(r for r in records if isinstance(r, LessonRecord) and r.completion.tool_calls)
    data = prepare([rec], tokenizer, max_len=1024, edge_mask=4)
    text = tokenizer.decode(list(data.train_lessons[0].student.scored_ids))
    assert text.startswith("<think>\nThe user wants the dentist")
    assert '"name": "calendar_search", "arguments": {"query": "dentist"}' in text
    assert text.endswith("</tool_call><|im_end|>")


def test_plain_completion_span_ends_with_end_of_turn(tokenizer: Any) -> None:
    prompt = [{"role": "user", "content": "Hi"}]
    seq = encode_turn(tokenizer, prompt, {"role": "assistant", "content": "Hello there."}, None, {}, 1024)
    assert tokenizer.decode(list(seq.scored_ids)) == "Hello there.<|im_end|>"
    context = tokenizer.decode(list(seq.input_ids[: seq.span_start]))
    assert context.endswith("<|im_start|>assistant\n")


def test_content_only_span_for_user_targets(tokenizer: Any) -> None:
    prompt = [{"role": "user", "content": "Reply to Anna."}]
    seq = encode_turn(tokenizer, prompt, {"role": "user", "content": "yes!! bring the wine"}, None, {}, 1024, True)
    assert tokenizer.decode(list(seq.scored_ids)) == "yes!! bring the wine"
    with pytest.raises(RenderError):
        render_scored_turn(tokenizer, prompt, {"role": "user", "content": ""}, None, {}, content_only=True)


def test_left_truncation_keeps_the_scored_span(tokenizer: Any) -> None:
    long_prompt = [{"role": "user", "content": "x " * 400}]
    seq = encode_turn(tokenizer, long_prompt, {"role": "assistant", "content": "Short answer."}, None, {}, 64)
    assert len(seq.input_ids) == 64
    assert tokenizer.decode(list(seq.scored_ids)) == "Short answer.<|im_end|>"


def test_truncate_left_edge_cases() -> None:
    ids = list(range(10))
    assert _truncate_left(ids, 6, 20) == (ids, 6)
    assert _truncate_left(ids, 6, 5) == ([5, 6, 7, 8, 9], 1)
    # The span alone overflows: training refuses to cut the completion (§4.7.4 step 9) ...
    with pytest.raises(RenderError, match="does not fit max_seq_len=4"):
        _truncate_left(ids, 2, 4)
    # ... evals may score the head of an over-long target (one context token + the head of the span).
    assert _truncate_left(ids, 2, 4, keep_span_head=True) == ([1, 2, 3, 4], 1)


def test_overlong_completion_skips_the_record(records: list[Any], tokenizer: Any) -> None:
    rec = next(r for r in records if isinstance(r, LessonRecord) and r.split == "train")
    long = rec.model_copy(
        update={"completion": rec.completion.model_copy(update={"content": "word " * 400, "tool_calls": None})}
    )
    data = prepare([long], tokenizer, max_len=256, edge_mask=4)
    assert data.train_lessons == []
    assert len(data.skipped) == 1 and "does not fit max_seq_len=256" in data.skipped[0][1]


def test_raw_text_encoders(tokenizer: Any) -> None:
    seq = encode_text(tokenizer, "hello world", 100)
    assert seq.span_start == 1 and len(seq.input_ids) == 11
    comp = encode_text_completion(tokenizer, "Q: 2+2?\nA:", " 4", 100)
    assert tokenizer.decode(list(comp.scored_ids)) == " 4"
    with pytest.raises(RenderError):
        encode_text_completion(tokenizer, "Q", "", 100)


def test_message_conversion() -> None:
    user = UserChatMessage.model_validate(
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "What is this?"},
                {"type": "image_url", "image_url": {"url": "blob:x"}},
            ],
        }
    )
    assert message_to_template(user) == {"role": "user", "content": f"What is this?\n{IMAGE_PLACEHOLDER}"}
    asst = AssistantChatMessage.model_validate(
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {"id": "a", "function": {"name": "f", "arguments": '{"x": 1}'}},
                {"id": "b", "function": {"name": "g", "arguments": "not json"}},
            ],
        }
    )
    out = message_to_template(asst)
    assert out["content"] == ""
    assert out["tool_calls"][0]["function"]["arguments"] == {"x": 1}
    assert out["tool_calls"][1]["function"]["arguments"] == "not json"


def test_records_too_short_for_the_edge_mask_are_skipped(tokenizer: Any) -> None:
    lesson = next(line for line in dataset_lines() if line["type"] == "lesson")
    lesson["completion"] = {"role": "assistant", "content": "ok"}
    rec = DATASET_RECORD.validate_python(lesson)
    data = prepare([rec], tokenizer, max_len=1024, edge_mask=8)
    assert data.train_lessons == []
    assert data.skipped and "needs more than 16" in data.skipped[0][1]


def test_lessons_manifest_extracts_lesson_text(records: list[Any]) -> None:
    entries = lessons_manifest(records)
    assert len(entries) == 8
    first = entries[0]
    assert first["lesson_id"] == "L0"
    assert first["text"] == "When the user asks about plans, check the calendar before answering."
    assert first["moments"] == [100]
    assert lesson_text(records[0]) == first["text"]


def test_heldout_anchor_split_is_deterministic() -> None:
    picks = [is_heldout_anchor(f"x-{i}") for i in range(2000)]
    assert picks == [is_heldout_anchor(f"x-{i}") for i in range(2000)]
    assert 0.11 < sum(picks) / len(picks) < 0.19


def test_token_seq_properties() -> None:
    seq = TokenSeq((1, 2, 3, 4), 2)
    assert seq.span_len == 2 and seq.scored_ids == (3, 4)
