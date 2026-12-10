/**
 * `voyager flowmusic`: a song on Flow Music. Its Chat settings hold three
 * menus, set in one `model.select` by their menu text: Instrument (`--model`,
 * e.g. "Lyria 3.5"), Ghostwriter (`--lyrics standard|pro`) and Producer
 * (`--producer standard|fast`). It has no length or vocals control, so
 * `--length` and `--instrumental` become short lines appended to the prompt.
 * The tracks it makes are saved under `files/`.
 */
import { FLOWMUSIC_GHOSTWRITERS, FLOWMUSIC_PRODUCERS } from '@voyager-crew/bridge-protocol';

import type { ForegroundContext, ParsedArgs } from '../../src/plugins/api';
import { failure } from '../../src/util/errors';
import type { AskInput } from '../ask/run';
import {
  choiceOption,
  commonInput,
  conversationOptions,
  defined,
  modelOptions,
  siteConversation,
  textOption,
} from './input';

export const FLOWMUSIC_OPTIONS = {
  ...conversationOptions('flowmusic'),
  model: {
    type: 'string',
    summary: 'the instrument by its menu text: "Lyria 3.5" or "Lyria 3 Pro"',
  },
  lyrics: { type: 'string', summary: 'the ghostwriter for the lyrics: standard or pro' },
  producer: { type: 'string', summary: 'the producer: standard or fast' },
  length: {
    type: 'string',
    summary: 'ask for a length in the prompt: 30s, 2m, 1m30s or seconds (90)',
  },
  instrumental: { type: 'boolean', summary: 'ask for no vocals in the prompt' },
} as const;

/** Longest length asked for, in seconds. */
const MAX_LENGTH_S = 30 * 60;

function unit(count: number, name: string): string {
  return `${count} ${name}${count === 1 ? '' : 's'}`;
}

/** `30s`, `2m`, `1m30s` or bare seconds as a phrase ("about 1 minute 30 seconds"); junk is refused. */
function lengthPhrase(raw: string): string {
  const match = /^(?:(\d{1,3})m)?(?:(\d{1,4})s?)?$/i.exec(raw.trim());
  const minutes = Number(match?.[1] ?? 0);
  const seconds = Number(match?.[2] ?? 0);
  const total = minutes * 60 + seconds;
  if (match === null || raw.trim() === '' || total < 1 || total > MAX_LENGTH_S) {
    throw failure(
      'bad-request',
      `--length must be like 30s, 2m, 1m30s or 90 (seconds), at most 30m (got ${raw})`,
    );
  }
  const m = Math.floor(total / 60);
  const s = total % 60;
  const parts = [...(m > 0 ? [unit(m, 'minute')] : []), ...(s > 0 ? [unit(s, 'second')] : [])];
  return `about ${parts.join(' ')}`;
}

export async function prepareFlowMusic(fg: ForegroundContext, argv: ParsedArgs): Promise<AskInput> {
  const options = modelOptions({
    ghostwriter: choiceOption(argv, 'lyrics', FLOWMUSIC_GHOSTWRITERS),
    producer: choiceOption(argv, 'producer', FLOWMUSIC_PRODUCERS),
  });
  const length = textOption(argv, 'length', 16);
  const lines = [
    ...(argv.options.instrumental === true ? ['Instrumental only, no vocals.'] : []),
    ...(length === undefined ? [] : [`Length: ${lengthPhrase(length)}.`]),
  ];
  const target = await siteConversation(fg, argv, 'flowmusic');
  const common = await commonInput(fg, argv, 'flowmusic');
  return defined({
    ...common,
    prompt: lines.length === 0 ? common.prompt : `${common.prompt}\n\n${lines.join('\n')}`,
    model: textOption(argv, 'model', 200),
    modelOptions: options,
    conversationId: target?.conversationId,
  });
}
