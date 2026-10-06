import { loadConfiguration, TRANSCRIPTION_CONFIG_FILE } from './transcription/configuration.js';
import type { TranscriptionConfiguration } from './transcription/configuration.js';
import { createRecognizer } from './transcription/protocol.js';
import type { LocalTranscriber } from './transcription/protocol.js';
import { TranscriptionError } from './transcription/errors.js';

export { TranscriptionError } from './transcription/errors.js';
export type { LocalTranscriber, TranscriptionResult, TranscriptionState, TranscriptionSegment, PCMInput } from './transcription/protocol.js';

// configFile is a trusted operator/test seam, never received audio or agent input.
export async function createLocalTranscriber({ configFile = TRANSCRIPTION_CONFIG_FILE }: { configFile?: string } = {}): Promise<LocalTranscriber> {
  let configuration: TranscriptionConfiguration | null = null, configurationError: TranscriptionError | null = null;
  try { configuration = await loadConfiguration(configFile); } catch (error) {
    configurationError = error instanceof TranscriptionError ? error : new TranscriptionError('TRANSCRIPTION_CONFIG_INVALID');
  }
  return createRecognizer({ configuration, configurationError });
}
