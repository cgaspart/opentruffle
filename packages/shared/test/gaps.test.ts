import { describe, expect, it } from 'vitest';
import {
  ApprovalNodeData,
  BenchmarkFile,
  CalendarListEventsResult,
  ContextItemNodeData,
  CREDENTIAL_ROUTE_KEYS,
  DreamDoctorReport,
  EPHEMERAL_EVENTS,
  EVENT_PAYLOADS,
  HostDoctorReport,
  InstallRequest,
  isPersistedEmit,
  NODE_ROLE_BY_KIND,
  OPTIONALLY_EPHEMERAL_EVENTS,
  RestoreRequest,
  routes,
  SecretKey,
  SendMessage,
  SettingsPatch,
  SettingsSchema,
  UpdateInfo,
} from '../src/index.js';

describe('contract gaps closed after wave 4', () => {
  it('seq semantics: ephemeral types are never persisted, persist:false works for any type', () => {
    for (const t of ['node.delta', 'ambient.state', 'meeting.transcript'] as const) {
      expect(EPHEMERAL_EVENTS.has(t)).toBe(true);
      expect(isPersistedEmit(t)).toBe(false);
      expect(isPersistedEmit(t, { persist: true })).toBe(false);
    }
    expect(isPersistedEmit('node.created')).toBe(true);
    expect(isPersistedEmit('dream.progress', { persist: false })).toBe(false);
    for (const t of OPTIONALLY_EPHEMERAL_EVENTS) expect(EPHEMERAL_EVENTS.has(t)).toBe(false);
    expect(
      EVENT_PAYLOADS['meeting.transcript'].parse({
        meeting_id: 'm1',
        thread_id: 4,
        seq: 2,
        segments: [{ start_ms: 0, end_ms: 900, text: 'hello' }],
        final: false,
      }).segments,
    ).toHaveLength(1);
  });

  it('approvals: list and get routes; approval nodes are events that mirror the decision', () => {
    expect(routes['GET /approvals'].query.parse({ state: 'pending', thread_id: '3', limit: '5' })).toEqual({
      state: 'pending',
      thread_id: 3,
      limit: 5,
    });
    expect(routes['GET /approvals/:id'].path).toBe('/approvals/:id');
    expect(NODE_ROLE_BY_KIND.approval).toBe('event');
    expect(NODE_ROLE_BY_KIND.action).toBe('event');
    expect(ApprovalNodeData.parse({ approval_id: 'a', state: 'rejected', note: 'no' }).state).toBe('rejected');
    expect(() => ApprovalNodeData.parse({ approval_id: 'a', state: 'maybe' })).toThrow();
  });

  it('runs, meetings and transcripts are readable', () => {
    expect(routes['GET /runs/:id'].params.parse({ id: 'r1' })).toEqual({ id: 'r1' });
    expect(routes['GET /meetings'].query.parse({ include_open: 'false', limit: '10' })).toEqual({
      include_open: false,
      limit: 10,
    });
    expect(routes['GET /meetings/:id/transcript'].query.parse({ from_ms: '1000' })).toEqual({ from_ms: 1000 });
    expect(
      ContextItemNodeData.parse({ purpose: 'meeting_transcript', meeting_id: 'm', from_ms: 0, to_ms: 5000 }),
    ).toMatchObject({ meeting_id: 'm', to_ms: 5000 });
  });

  it('login can return the session token; the LAN CA is public', () => {
    expect(routes['POST /auth/login'].body.parse({ passphrase: 'x', return_token: true }).return_token).toBe(true);
    expect(
      routes['POST /auth/login'].response.parse({ session: { device_id: 'd', expires_at: 1 }, token: 't' }),
    ).toEqual({ session: { device_id: 'd', expires_at: 1 }, token: 't' });
    expect(routes['GET /system/lan/ca.crt'].auth).toBe('none');
  });

  it('secrets, exports, backups and restore are in the route table', () => {
    expect(routes['PUT /secrets/:key'].params.parse({ key: 'brave_api_key' })).toEqual({ key: 'brave_api_key' });
    expect(() => routes['PUT /secrets/:key'].params.parse({ key: 'vault.master' })).toThrow();
    expect(SecretKey.options).toContain('frontier.anthropic.api_key');
    expect(routes['GET /system/exports/:token'].responseKind).toBe('binary');
    expect(RestoreRequest.parse({ backup: 'latest', confirm: 'RESTORE' })).toEqual({
      backup: 'latest',
      extras: false,
      confirm: 'RESTORE',
    });
    expect(() => RestoreRequest.parse({ backup: 'latest' })).toThrow();
    for (const k of CREDENTIAL_ROUTE_KEYS) expect(Object.keys(routes)).toContain(k);
    expect(CREDENTIAL_ROUTE_KEYS).toContain('POST /system/restore');
    expect(UpdateInfo.parse({ ...baseUpdate(), last_result: null }).last_result).toBeNull();
  });

  it('defaults chat thinking to low without forcing a per-message override', () => {
    expect(SettingsSchema.parse({}).reasoning_effort).toBe('low');
    expect(SendMessage.parse({ text: 'hello' })).not.toHaveProperty('reasoning');
    for (const level of ['off', 'low', 'high']) {
      expect(SettingsPatch.parse({ reasoning_effort: level })).toEqual({ reasoning_effort: level });
      expect(SendMessage.parse({ text: 'hello', reasoning: level }).reasoning).toBe(level);
    }
    expect(SettingsPatch.safeParse({ reasoning_effort: 'unknown' }).success).toBe(false);
    expect(SendMessage.safeParse({ text: 'hello', reasoning: 'unknown' }).success).toBe(false);
  });

  it('PUT /settings patches keep missing keys missing', () => {
    expect(SettingsPatch.parse({ timezone: 'Europe/Lisbon' })).toEqual({ timezone: 'Europe/Lisbon' });
    expect(SettingsPatch.parse({})).toEqual({});
    // The old body (SettingsSchema.partial()) filled every key with its default.
    expect(Object.keys(SettingsSchema.partial().parse({})).length).toBeGreaterThan(1);
    expect(routes['PUT /settings'].body).toBe(SettingsPatch);
    expect(() => SettingsPatch.parse({ airgap: 'yes' })).toThrow();
  });

  it('app bundles upload into an install source; dream doctor runs over HTTP', () => {
    expect(routes['POST /apps/bundles'].bodyKind).toBe('binary');
    expect(InstallRequest.parse({ source: `upload:${'a'.repeat(64)}`, kind: 'upload' }).kind).toBe('upload');
    expect(routes['POST /dreams/doctor'].body.parse({ steps: 5 })).toEqual({ steps: 5 });
    expect(DreamDoctorReport.parse({ checks: [{ name: 'load', ok: true }] })).toEqual({
      ok: true,
      served: false,
      checks: [{ name: 'load', ok: true, detail: '', status: 'ok' }],
      targets: {},
      adapter_dir: null,
      gguf_path: null,
      max_seq_len: null,
      peak_mem_gb: null,
    });
  });

  it('doctor and benchmark files have schemas', () => {
    const bench = BenchmarkFile.parse({
      version: 1,
      measured_at: 1,
      profile: 'standard',
      engine_unit: 'ot-llm-core',
      engine_url: 'http://127.0.0.1:7301',
      model: null,
      prefill_tok_s: 900,
      decode_tok_s: 40,
      ttft_ms: 300,
      prompt_tokens: 512,
      completion_tokens: 64,
      speed_method: 'engine',
      kv_compute_bytes: 1024,
      kv_compute_method: 'engine_log',
      kv_budget_bytes: 2048,
      ctx_total: 65536,
    });
    expect(
      HostDoctorReport.parse({
        version: 1,
        ok: true,
        generated_at: 1,
        host: 'box',
        profile: 'standard',
        data_dir: '/var/lib/opentruffle',
        checks: [{ name: 'disk', status: 'pass', detail: 'ok' }],
        benchmark: bench,
        files: { doctor: null, benchmark: null },
      }).benchmark?.kv_compute_bytes,
    ).toBe(1024);
  });

  it('calendar apps share one list_events result shape', () => {
    const r = CalendarListEventsResult.parse({
      time_zone: 'Europe/Lisbon',
      events: [
        {
          id: 'e1',
          calendar_id: 'c',
          calendar: 'Work',
          title: 'Standup',
          start: '2026-12-08T09:00:00+00:00',
          end: '2026-12-08T09:15:00+00:00',
          all_day: false,
          time_zone: 'Europe/Lisbon',
          status: 'confirmed',
          attendees: [{ email: 'a@example.com', status: 'accepted' }],
          recurring: true,
        },
      ],
    });
    expect(r.events[0]?.title).toBe('Standup');
  });
});

function baseUpdate() {
  return {
    current: '0.1.0',
    latest: null,
    available: false,
    downloaded: false,
    notes: null,
    checked_at: null,
    enabled: false,
  };
}
