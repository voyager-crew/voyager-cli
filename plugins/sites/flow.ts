/**
 * `voyager flow`: images or videos on Google Flow. Everything in its settings
 * popover goes through one `model.select`: `--media`, `--video-type`,
 * `--aspect`, `--duration`, `--resolution`, `--count`, `--model` (menu text)
 * and `--agent` (Flow Agent, off unless asked). `--project` asks in a project
 * by name, id or link; without it a new project is named from the prompt.
 */
import type { ForegroundContext, ParsedArgs } from '../../src/plugins/api';
import { failure } from '../../src/util/errors';
import type { AskInput } from '../ask/run';
import {
  aspectOption,
  choiceOption,
  commonInput,
  countOption,
  defined,
  modelOptions,
  optionList,
  textOption,
  workspaceOption,
} from './input';

export const FLOW_OPTIONS = {
  media: { type: 'string', summary: 'what to make: image or video' },
  'video-type': { type: 'string', summary: 'with --media video: frames or ingredients' },
  aspect: { type: 'string', summary: 'aspect ratio, e.g. 16:9 or 9:16' },
  duration: { type: 'string', summary: 'video length in seconds, e.g. 8s' },
  resolution: { type: 'string', summary: 'video resolution: 360p or 720p' },
  count: { type: 'string', summary: 'how many to make at once, 1-4' },
  model: { type: 'string', summary: 'the model by its menu text, e.g. "Omni 1.2 Flash"' },
  agent: { type: 'boolean', summary: 'leave Flow Agent on (off otherwise)' },
  project: { type: 'string', summary: 'ask in this Flow project (name, id or link)' },
} as const;

export async function prepareFlow(fg: ForegroundContext, argv: ParsedArgs): Promise<AskInput> {
  const mediaMode = choiceOption(argv, 'media', ['image', 'video'] as const);
  const videoType = choiceOption(argv, 'video-type', ['frames', 'ingredients'] as const);
  if (videoType !== undefined && mediaMode !== 'video') {
    throw failure('bad-request', '--video-type needs --media video');
  }
  // Frames mode has two slots: the first --attach is the Start frame, the second the End.
  if (videoType === 'frames' && optionList(argv.options.attach).length > 2) {
    throw failure('bad-request', '--video-type frames takes at most two --attach (Start, End)');
  }
  const options = modelOptions({
    mediaMode,
    videoType,
    aspectRatio: aspectOption(argv),
    duration: textOption(argv, 'duration', 16),
    resolution: choiceOption(argv, 'resolution', ['360p', '720p'] as const),
    count: countOption(argv, 4),
    // New projects open with Flow Agent on; without `--agent` the prompt goes straight to the model.
    agentMode: argv.options.agent === true,
  });
  const project = workspaceOption(argv, 'project');
  const common = await commonInput(fg, argv, 'flow');
  return defined({
    ...common,
    model: textOption(argv, 'model', 200),
    modelOptions: options,
    project,
  });
}
