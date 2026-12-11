const MESSAGES = Object.freeze({
  TRANSCRIPTION_NOT_CONFIGURED: 'Local Whisper is not configured. The operator must run transcription:setup before requesting transcripts.',
  TRANSCRIPTION_CONFIG_INVALID: 'Local Whisper configuration or protected runtime files are invalid. The operator must repair or rerun transcription:setup.',
  TRANSCRIPTION_PCM_INVALID: 'Transcription requires nonempty mono 16000 Hz PCM16 containing at most 5000 ms of complete samples.',
  TRANSCRIPTION_BUSY: 'A local transcription is already running. No additional audio was queued.',
  TRANSCRIPTION_CANCELLED: 'Local transcription was cancelled. No transcript is available for this chunk.',
  TRANSCRIPTION_TIMEOUT: 'Local transcription exceeded its bounded processing time. Termination was requested; no transcript is available. Inspect stopping state before resuming.',
  TRANSCRIPTION_WORKER_FAILED: 'The local Whisper worker failed. No transcript is available; inspect the local installation before an explicit later request.',
  TRANSCRIPTION_RESULT_INVALID: 'The local Whisper worker returned an invalid transcript. No transcript is available for this chunk.',
  TRANSCRIPTION_CLOSED: 'The local transcription backend is closed.',
  TRANSCRIPTION_STOP_FAILED: 'Local transcription worker termination is unconfirmed. No replacement worker may start until exit is confirmed; inspect local stopping state.',
  TRANSCRIPTION_SETUP_INVALID: 'Local transcription setup arguments or protected installation paths are invalid. Supply an absolute usable Python path.',
  TRANSCRIPTION_SETUP_BUSY: 'Local transcription setup ownership is busy or needs repair. Inspect the configuration outcome before starting another setup.',
  TRANSCRIPTION_SETUP_FAILED: 'Local transcription setup failed. Check the selected Python runtime, internet access and local installation permissions before explicitly trying again.',
  TRANSCRIPTION_SETUP_TIMEOUT: 'Local transcription setup exceeded its bounded time and was stopped. No new configuration was committed.',
});

export type TranscriptionErrorCode = keyof typeof MESSAGES;
function knownCode(code: string): code is TranscriptionErrorCode { return Object.hasOwn(MESSAGES, code); }

export class TranscriptionError extends Error {
  readonly code: TranscriptionErrorCode;
  phase?: string;
  configurationWriteAttempted?: boolean;
  filesystemCode?: string;
  constructor(code: string) {
    const safeCode = knownCode(code) ? code : 'TRANSCRIPTION_WORKER_FAILED';
    super(MESSAGES[safeCode]);
    this.name = 'TranscriptionError';
    this.code = safeCode;
    this.stack = `${this.name}: ${this.message}`;
  }
}
