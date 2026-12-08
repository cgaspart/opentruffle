/** Base class for errors the HTTP layer maps to a status code. */
export class SpeechError extends Error {
  override name = 'SpeechError';
  constructor(
    message: string,
    readonly code: string,
    readonly status: 400 | 404 | 409 | 413 | 415 | 503,
  ) {
    super(message);
  }
}

/** The audio could not be parsed or decoded. */
export class AudioDecodeError extends SpeechError {
  override name = 'AudioDecodeError';
  constructor(message: string) {
    super(message, 'invalid_audio', 400);
  }
}

/** A container or codec we cannot decode (and no ffmpeg fallback is available). */
export class UnsupportedAudioError extends SpeechError {
  override name = 'UnsupportedAudioError';
  constructor(message: string) {
    super(message, 'unsupported_audio', 415);
  }
}

/** The audio exceeds the configured length or size limit. */
export class AudioTooLongError extends SpeechError {
  override name = 'AudioTooLongError';
  constructor(message: string) {
    super(message, 'audio_too_long', 413);
  }
}

/** A speech model is missing (run `ot models pull`) or the engine failed to load it. */
export class SpeechUnavailableError extends SpeechError {
  override name = 'SpeechUnavailableError';
  constructor(message: string) {
    super(message, 'speech_unavailable', 503);
  }
}

export class UnknownVoiceError extends SpeechError {
  override name = 'UnknownVoiceError';
  constructor(voice: string) {
    super(`unknown voice "${voice}"`, 'unknown_voice', 400);
  }
}

export class MeetingNotFoundError extends SpeechError {
  override name = 'MeetingNotFoundError';
  constructor(id: string) {
    super(`meeting ${id} not found`, 'not_found', 404);
  }
}

/** The meeting is not in a state that allows the request (ended, out-of-order window exceeded, ...). */
export class MeetingStateError extends SpeechError {
  override name = 'MeetingStateError';
  constructor(message: string, code = 'meeting_state') {
    super(message, code, 409);
  }
}
