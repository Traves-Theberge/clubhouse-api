import { loadConfiguration, TRANSCRIPTION_CONFIG_FILE } from './transcription/configuration.mjs';
import { createRecognizer } from './transcription/protocol.mjs';
import { TranscriptionError } from './transcription/errors.mjs';

export { TranscriptionError } from './transcription/errors.mjs';

// configFile is a trusted operator/test seam, never received audio or agent input.
export async function createLocalTranscriber({ configFile = TRANSCRIPTION_CONFIG_FILE } = {}) {
  let configuration = null, configurationError = null;
  try { configuration = await loadConfiguration(configFile); } catch (error) {
    configurationError = error instanceof TranscriptionError ? error : new TranscriptionError('TRANSCRIPTION_CONFIG_INVALID');
  }
  return createRecognizer({ configuration, configurationError });
}
