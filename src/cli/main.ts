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

const USAGE = `voyager ${CLI_VERSION}: drive ChatGPT & Google AI (Gemini, Flow, Flow Music, NotebookLM, AI Studio) locally

usage:
  voyager pair [--revoke]              pair the browser extension (one-time code)
  voyager ask "<prompt>" [--json]      ChatGPT: new conversation, send, wait, save response.md
                                       and the files the reply offers under files/
        [--model pro|extra-high|high|medium|instant|current]
        [--attach <file|folder>]...    upload files; folders are zipped, credentials left out
        [--preset math | <file>]       prepend the math research opening or a UTF-8 text file
        [--dry-run]                    pack attachments and print the job input, send nothing
        [--chat <link|id> | --continue] ask in an existing conversation, or the last one used
        [--project <name|id>]          ask in a new chat of a ChatGPT project
        [--include-thoughts]           write thoughts.md alongside response.md when available
        [--no-files]                   ask or read: leave the reply's files on the site
        [--timeout 30m] [--no-wait] [--keep-tab]
  voyager gemini|flow|flowmusic|notebooklm|aistudio --prompt "<prompt>" (or the words after it)
                                       the same on Google's sites (turn each on in the popup);
                                       images, videos and tracks go to files/, thinking to thoughts.md
        [--attach <file>]... [--no-files] [--timeout 30m] [--no-wait] [--keep-tab] [--json]
        [--chat <link|id> | --continue] (per site; not flow)
    gemini    [--model auto|hydrogen|neon|carbon|<menu text>] [--thinking low|medium|high]
              [--mode chat|task] [--temp] [--gem <id|url>] [--notebook <name|id|url>]
              [--tool image|video|music|canvas|search|deep-research|learning]...
              [--auto-confirm-research] (on with deep-research)
    flow      [--media image|video] [--video-type frames|ingredients] [--aspect 16:9]
              [--duration 8s] [--resolution 360p|720p] [--count 1-4] [--model <menu text>]
              [--agent] (Flow Agent, off otherwise) [--project <name|id|url>]
    flowmusic [--model "Lyria 3.5"|"Lyria 3 Pro"] [--lyrics standard|pro] [--producer standard|fast]
              [--length 30s|2m|1m30s] [--instrumental] (both asked for in the prompt)
    notebooklm [--notebook <name|id|url> | --new-notebook <name>] [--source <file>]...
              [--tool fast-research|web|deep-research|audio-overview|video-overview|
                      mind-map|study-guide|briefing|report]...
    aistudio  --model <id> (e.g. gemini-4-neon, gemini-nano-banana-3, lyria-3.5)
              [--thinking minimal|low|medium|high|extra-high] [--system <text|@file>]
              [--tool search|url-context|code-execution|structured-outputs|function-calling|
                      image-search]... [--no-search] (Google Search grounding is on by default)
              [--aspect 16:9|auto] [--resolution 1K|720p] [--duration 4] [--count 1-8]
              [--format images-only|images-and-text] [--background auto|opaque|transparent]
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
