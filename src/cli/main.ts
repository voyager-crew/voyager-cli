/**
 * `voyager`: the local half of the Voyager Local Bridge.
 * Built-ins are dispatched here; anything else is looked up among plugin commands.
 */
import { PluginRegistry } from '../plugins/registry';
import { statePaths } from '../state/paths';
import { BridgeFailure, toBridgeError } from '../util/errors';
import { CLI_VERSION } from '../version';
import { extensionPluginCommand } from './commands/extensionPlugin';
import { commandsCommand, statusCommand } from './commands/info';
import { callCommand, jobCommand } from './commands/job';
import { pairCommand } from './commands/pair';
import { pluginCommand } from './commands/plugin';
import { serveCommand } from './commands/serve';
import { updateCommand } from './commands/update';
import { exitForError } from './exitCodes';
import { note, printJson, printLine } from './output';

const USAGE = `voyager ${CLI_VERSION}: drive ChatGPT & Google AI (Gemini, Flow, Flow Music, NotebookLM) locally

usage:
  voyager pair [--revoke]              pair the browser extension (one-time code)
  voyager ask "<prompt>" [--json]      new conversation, send, wait, save response.md
                                       and the files/media the reply offers under files/
        [--site chatgpt|gemini|flow|flowmusic|notebooklm] (auto-inferred from URL/flags; or VOYAGER_SITE)
        [--model <name>]               ChatGPT: pro|extra-high|high|medium|instant|current
                                       Gemini: auto|hydrogen|4-hydrogen|neon|4-neon|carbon|4-carbon|current
                                       Flow: nano-banana|nano-banana-2.1|omni|omni-1.2-flash|veo|veo-3.1-lite|current
        [--thinking low|medium|high]   Gemini thinking level
        [--tool <name>]...             Gemini tool (repeatable: search, canvas, deep-research, image, video, music, learning)
        [--mode chat|task] [--temp]    conversation mode (new Gemini chats default to task; --mode chat forces chat; --temp falls back to chat with notice)
        [--gem <id|url>]               ask with a Gemini Gem
        [--notebook <name|id>]         ask in a NotebookLM / Gemini notebook
        [--media image|video|audio] [--video-type frames|ingredients] [--ratio 16:9] [--duration 8s] [--count 1..4] [--agent-mode]
        [--include-thoughts]           write thoughts.md alongside response.md when available
        [--auto-confirm-research]      auto-confirm Gemini Deep Research plan
        [--attach <file|folder>]...    upload files; folders are zipped, credentials left out
        [--preset math | <file>]       prepend the math research opening or a UTF-8 text file
        [--dry-run]                    pack attachments and print the job input, send nothing
        [--chat <link|id> | --continue] ask in an existing conversation, or the last one used (per site)
        [--project <name|id>]          ask in a new chat of a project/notebook
        [--no-files]                   ask or read: leave the reply's files on the site
        [--timeout 30m] [--no-wait] [--keep-tab]
  voyager read <link|id> [--json]      save an existing conversation's last finished reply and its files
        [--site <site>] [--include-thoughts] [--no-files] [--keep-tab]
  voyager project list | create <name> | open <project> [--view chat|sources] | files <project>
        | upload <project> <file|folder> | remove <project> <file> [--yes]
        [--site chatgpt|gemini|flow|notebooklm] [--keep-tab]
  voyager notebook list | create <name> | open <nb> | files <nb> | upload <nb> <file|folder> | remove <nb> <file> [--yes]
        [--site notebooklm|gemini] [--keep-tab]
  voyager status [--json]              serve, pairing, per-site bridge status, and active jobs
  voyager commands [--json]            plugin commands and extension ops
  voyager call <op> [--params JSON]    run one extension op (debugging); files.download saves the file
  voyager job list | show <id> | wait <id> [--timeout 30m] | cancel <id>
        long replies (Pro can take hours): ask --no-wait, then repeat job wait <id> --timeout 10m
        while it exits 4; never resend the prompt
  voyager plugin create <dir> | check <dir>   write a Voyager extension plugin
  voyager serve [--foreground | --stop]
  voyager update [--json]              update the CLI (global npm install), restart serve onto it,
                                       refresh the extension's page data, report its version

each job opens its own browser tab and closes it when it ends, also after a failure,
unless --keep-tab; one you need to look at (sign-in, an unconfirmed send) stays open
ChatGPT results name the ChatGPT plan the pages last showed (JSON: account; may trail a change)
exit codes: 0 ok, 2 failed (data), 3 needs a person, 4 wait timed out (job continues),
            5 busy (one job at a time, unless parallel jobs are on in the Voyager popup),
            6 transient/detached/reply-stalled, 7 not paired or extension offline
            a reply saved with some files not downloaded is 0: see failedFiles (JSON) or stderr
state: ~/.voyager (override with VOYAGER_HOME)`;

async function main(argv: readonly string[]): Promise<number> {
  const paths = statePaths();
  const registry = new PluginRegistry();
  const [command, ...rest] = argv;
  switch (command) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      printLine(USAGE);
      return 0;
    case '--version':
    case '-v':
      printLine(CLI_VERSION);
      return 0;
    case 'serve':
      return serveCommand(paths, rest);
    case 'pair':
      return pairCommand(paths, rest);
    case 'status':
      return statusCommand(paths, rest);
    case 'commands':
      return commandsCommand(paths, rest);
    case 'call':
      return callCommand(paths, registry, rest);
    case 'job':
      return jobCommand(paths, registry, rest);
    case 'plugin':
      return extensionPluginCommand(rest);
    case 'update':
      return updateCommand(paths, rest);
    default: {
      const found = registry.findCommand(command);
      if (found === undefined) {
        note(`unknown command: ${command}\n\n${USAGE}`);
        return 2;
      }
      return pluginCommand(paths, registry, found, rest);
    }
  }
}

const argv = process.argv.slice(2);
main(argv).then(
  (code) => {
    process.exitCode = code;
  },
  (thrown: unknown) => {
    const error = toBridgeError(thrown);
    if (argv.includes('--json')) printJson({ ok: false, error });
    else note(`voyager: ${error.code}: ${error.message}`);
    if (!(thrown instanceof BridgeFailure))
      note(String(thrown instanceof Error ? thrown.stack : thrown));
    process.exitCode = exitForError(error);
  },
);
