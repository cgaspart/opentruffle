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
    drop_order,
    encode_text,
    encode_text_completion,
    encode_turn,
    fit_turn,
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


def test_a_conversation_the_template_refuses_skips_the_record(
    records: list[Any], tokenizer: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    refuse = "{{ raise_exception('Unexpected argument types. Expected dict.') }}"
    monkeypatch.setattr(tokenizer, "chat_template", refuse)
    data = prepare(records[:1], tokenizer, 512, 4)
    assert len(data.skipped) == 1 and "Expected dict" in data.skipped[0][1]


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


LESSON = "When the user asks about plans, check the calendar before answering."
SYSTEM = "You are a personal assistant. Today is Tuesday."
TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "calendar_search",
            "description": "Search the calendar.",
            "parameters": {"type": "object", "properties": {"query": {"type": "string"}}},
        },
    }
]


def _agent_history(n: int) -> list[dict[str, Any]]:
    """``n`` earlier exchanges, each a user turn, a tool call, its result and an answer."""
    out: list[dict[str, Any]] = []
    for i in range(n):
        out += [
            {"role": "user", "content": f"Question {i}: what happened on day {i}? " + "Some detail. " * 4},
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"id": f"c{i}", "function": {"name": "calendar_search", "arguments": f'{{"query": "day {i}"}}'}}
                ],
            },
            {"role": "tool", "tool_call_id": f"c{i}", "content": f"Day {i}: " + "an event. " * 6},
            {"role": "assistant", "content": f"On day {i} you had an event."},
        ]
    return out


def _long_lesson(history: list[dict[str, Any]], user: str = "What am I doing tonight?") -> Any:
    return DATASET_RECORD.validate_python(
        {
            "type": "lesson",
            "id": "long-0",
            "lesson_id": "L-long",
            "category": "tool_use",
            "split": "train",
            "moment_node_id": 1,
            "student_prompt": [{"role": "system", "content": SYSTEM}, *history, {"role": "user", "content": user}],
            "teacher_prompt": [
                {"role": "system", "content": f"{SYSTEM}\n<lesson>{LESSON}</lesson>"},
                *history,
                {"role": "user", "content": user},
            ],
            "completion": {"role": "assistant", "content": "You have dinner with Sam at 19:00 at Lupa."},
            "tools": TOOLS,
        }
    )


def test_drop_order_drops_whole_turns_oldest_first_and_keeps_the_last_query() -> None:
    prompt = [
        {"role": "system", "content": "s"},
        {"role": "user", "content": "u0"},  # 1
        {"role": "assistant", "content": "a0"},  # 2
        {"role": "user", "content": "u1"},  # 3
        {"role": "assistant", "content": "", "tool_calls": []},  # 4
        {"role": "tool", "content": "t1"},  # 5
        {"role": "tool", "content": "t2"},  # 6
        {"role": "assistant", "content": "a1"},  # 7
    ]
    # The first exchange whole, then the in-progress agent turn by turn; the last query (3) stays.
    assert drop_order(prompt) == [[1, 2], [4, 5, 6], [7]]
    assert drop_order([{"role": "system", "content": "s"}]) == []
    no_user = [{"role": "assistant", "content": "a"}, {"role": "tool", "content": "t"}, {"role": "assistant"}]
    assert drop_order(no_user) == [[0, 1], [2]]


def test_overlong_history_keeps_the_lesson_and_tools_and_drops_whole_turns(tokenizer: Any) -> None:
    rec = _long_lesson(_agent_history(30))
    max_len = 1024
    data = prepare([rec], tokenizer, max_len=max_len, edge_mask=4)
    assert data.skipped == []
    ex = data.train_lessons[0]
    assert len(ex.teacher.input_ids) <= max_len and len(ex.student.input_ids) <= max_len
    teacher = tokenizer.decode(list(ex.teacher.input_ids))
    student = tokenizer.decode(list(ex.student.input_ids))
    for text in (teacher, student):
        assert text.startswith(f"<|im_start|>system\n{SYSTEM}")
        assert '"name": "calendar_search"' in text.split("</tools>")[0]  # the tool definitions survive
        # The oldest dialogue went, whole turns at a time: the system section is followed by a user turn.
        assert text.split("</tools><|im_end|>\n", 1)[1].startswith("<|im_start|>user\nQuestion ")
        assert "Question 0:" not in text and "Question 29:" in text
        assert text.endswith("You have dinner with Sam at 19:00 at Lupa.<|im_end|>")
    assert f"<lesson>{LESSON}</lesson>" in teacher  # conditioned on the lesson (§4.7.4 step 1)
    # Both sides dropped the same turns: same dialogue after the system section.
    assert teacher.split("</tools>", 1)[1] == student.split("</tools>", 1)[1]


def test_one_long_user_turn_is_cut_after_the_system_section(tokenizer: Any) -> None:
    rec = _long_lesson([], user="Pasted notes: " + "lorem ipsum dolor " * 200 + "What am I doing tonight?")
    fitted = fit_turn(
        tokenizer,
        [message_to_template(m) for m in rec.teacher_prompt],
        message_to_template(rec.completion),
        [t.model_dump(mode="json") for t in rec.tools],
        {},
        512,
    )
    assert fitted.token_cut and len(fitted.seq.input_ids) == 512
    text = tokenizer.decode(list(fitted.seq.input_ids))
    # System section and the user turn's header kept; the oldest text of the message cut.
    assert text.startswith(f"<|im_start|>system\n{SYSTEM}\n<lesson>{LESSON}</lesson>")
    assert "</tools><|im_end|>\n<|im_start|>user\n" in text and "Pasted notes" not in text
    assert f"<lesson>{LESSON}</lesson>" in fitted.text and "Pasted notes" not in fitted.text
    assert text.endswith(
        "What am I doing tonight?<|im_end|>\n<|im_start|>assistant\n"
        + "You have dinner with Sam at 19:00 at Lupa.<|im_end|>"
    )


def test_a_lesson_that_cannot_fit_skips_the_record(tokenizer: Any) -> None:
    rec = _long_lesson([], user="Pasted notes: " + "lorem ipsum dolor " * 200)
    huge = "Always check the calendar. " * 40
    rec = rec.model_copy(
        update={
            "teacher_prompt": [
                rec.teacher_prompt[0].model_copy(update={"content": f"{SYSTEM}\n<lesson>{huge}</lesson>"}),
                *rec.teacher_prompt[1:],
            ]
        }
    )
    data = prepare([rec], tokenizer, max_len=256, edge_mask=4)
    assert data.train_lessons == []
    assert len(data.skipped) == 1 and "<lesson>" in data.skipped[0][1]
