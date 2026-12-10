/**
 * AI Studio's page for a fake extension: a new chat that gets its real id only
 * after the reply (`turns.waitReply`'s `conversation`), or a music session that
 * never does (`ephemeral`), with one generated file handed over as a blob.
 */
import {
  BRIDGE_PATHS,
  bridgePath,
  type OpName,
  type ValidatedBridgeTask,
} from '@voyager-crew/bridge-protocol';

import { sha256Hex } from '../../src/util/hash';
import { type FakeExtension, OpError, type OpHandler } from './fakeExtension';
import { data } from './server';

export const PROMPT_ID = '11XVTPnE30jhqOL4MF9fogEyHKkw4_nES';
export const SONG = Buffer.from('ID3 fake lyria mp3');
export const IMAGE = Buffer.from('\xff\xd8\xff fake jpeg', 'latin1');

interface Media {
  readonly name: string;
  readonly mime: string;
  readonly bytes: Buffer;
}

async function handOver(fake: FakeExtension, task: ValidatedBridgeTask, media: Media) {
  const file = {
    name: media.name,
    size: media.bytes.length,
    sha256: sha256Hex(media.bytes),
    mime: media.mime,
  };
  const created = await fake.request('POST', BRIDGE_PATHS.extBlobs, {
    jobId: task.jobId,
    taskId: task.taskId,
    ...file,
  });
  const { blobId } = data<{ blobId: string }>(created);
  const sent = await fake.request('POST', bridgePath.blob(blobId), {
    blobId,
    offset: 0,
    base64: media.bytes.toString('base64'),
  });
  if (sent.status !== 200) throw new OpError('bad-request', JSON.stringify(sent.json));
  data(await fake.request('POST', bridgePath.blobCommit(blobId)));
  return { blobId, ...file };
}

/** `music`: Lyria, never saved; otherwise an image chat saved as {@link PROMPT_ID} after the reply. */
export function aiStudioHandlers(
  getFake: () => FakeExtension,
  kind: 'music' | 'image',
): Partial<Record<OpName, OpHandler>> {
  const music = kind === 'music';
  const url = music
    ? 'https://aistudio.google.com/new_music?model=lyria-3.5'
    : 'https://aistudio.google.com/prompts/new_chat?model=gemini-nano-banana-3';
  const media: Media = music
    ? { name: 'Upbeat Lo-Fi Hip Hop Beat.mp3', mime: 'audio/mpeg', bytes: SONG }
    : { name: 'Generated Image.jpg', mime: 'image/jpeg', bytes: IMAGE };
  const markdown = music ? '## Upbeat Lo-Fi Hip Hop Beat' : '';
  return {
    'conversation.open': () => ({
      tabId: 21,
      url,
      docNonce: 'nonce-as',
      ready: { url, conversationId: null, loggedIn: true, mode: 'chat', evidence: {} },
    }),
    'model.select': (params) => {
      const model = (params as { target: { model: string } }).target.model;
      return {
        changed: false,
        observed: { modelId: model, modelLabel: model, effortIndex: null, effortMax: null },
        evidence: {},
      };
    },
    'tools.select': (params) => ({
      requested: (params as { tools: string[] }).tools,
      active: (params as { tools: string[] }).tools,
      available: ['search', 'image-search'],
      changed: true,
      evidence: {},
    }),
    'composer.send': () => ({
      conversationId: music ? 'aistudio-music' : 'aistudio-new-chat',
      url,
      userTurnKey: 'turn-user-1',
      ephemeral: true,
    }),
    'turns.waitReply': () => ({
      assistantTurnKey: 'turn-model-1',
      status: 'complete',
      elapsedMs: 50,
      evidence: {},
      ...(music
        ? {}
        : {
            conversation: {
              conversationId: PROMPT_ID,
              url: `https://aistudio.google.com/prompts/${PROMPT_ID}`,
            },
          }),
    }),
    'turns.read': () => ({
      markdown,
      turnKey: 'turn-model-1',
      textSha256: sha256Hex(markdown),
      files: [{ kind: 'media', label: media.name, controlRef: 'as:media:0' }],
    }),
    'files.download': (_params, task) => handOver(getFake(), task, media),
    'conversation.close': () => ({ closed: true }),
  };
}
