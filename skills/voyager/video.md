# Writing video prompts

Read this before sending a video prompt through `voyager flow --media video` or `voyager aistudio --model gemini-omni-1.2-flash`. Each prompt returns one clip; everything you control is in the prompt text and the flags. Rules below come from Google's Omni and Veo guides as of December 2026 and from a few side-by-side tests that showed their prompts and settings.

## Pick the model and place

| Need                                                               | Use                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Most clips: 3–15 s, frames or ingredients, edits and extends later | `flow --media video --model "Omni 1.2 Flash" --resolution 360p\|720p --duration 8s --count 1`. Credits per second: 1 at 360p, 3 at 720p, doubled for seconds 11–15; times the count (1–4). Upscaling a clip of up to 10 s to 1080p costs nothing; 4K (Ultra only) costs 50. |
| Cheap 4, 6 or 8 s takes that will never be edited or extended      | `flow --media video --model "Veo 3.1 - Lite"`: 720p only, ingredients give 8 s only. 5 credits a clip on Ultra.                                                                                                                                                             |
| A clip from a script with exact length and resolution              | `aistudio --model gemini-omni-1.2-flash --duration … --resolution 360p\|720p\|1080p\|4k --aspect 16:9\|9:16`. Always 24 fps; 1080p and 4K are upscales.                                                                                                                     |
| Still frames, character sheets, storyboards to feed a video        | Nano Banana 3: `flow --media image` or `aistudio --model gemini-nano-banana-3`.                                                                                                                                                                                             |

Veo 3.1 preview models are gone from AI Studio (2026-10-22). `--model` matches the page's menu text (Flow's are `Omni 1.2 Flash` and `Veo 3.1 - Lite`); on `model-not-found`, `bad-request` or `menu-not-found`, read `error.details.available`. Flow runs without `--project` start a new project each time.

The example prompt below, run on 2026-12-10 through `voyager flow` at 360p and 8 s, gave one 8.0 s, 24 fps, 640×360 shot with no cuts, no text and room tone only (8 credits).

## One prompt, one shot

Omni cuts between several shots and invents a story unless told otherwise. Write one moment per prompt, in this order:

1. **Shot and camera**: a shot size and one move: `wide`, `medium`, `close-up`; `static`, `locked off`, `slow push in`, `dolly`, `pan`, `tilt`, `crane`, `handheld`, `arc`. Add `In a single continuous shot, no scene cuts.`
2. **Subject and one action**: who or what, doing one thing. A prompt with "then … then …" turns to mush: split it into clips.
3. **Setting, light, style**: where, the light source and quality ("warm light through floor-to-ceiling windows"), the look ("film camera", "documentary").
4. **Timing** inside the clip, when it matters: `After 3 seconds, …` or `[0-3s] … [3-6s] …`. At most one event per 3 s.
5. **Sound** as its own sentences: ambience, effects, music or `No music.`
6. **Exclusions** as plain sentences: `No dialogue.`, `No on-screen text.` There is no negative-prompt field.

Write the prompt in English. Length goes in `--duration`, never in the text: the flag wins.

```text
Wide shot, slow push in. In a single continuous shot, no scene cuts. An empty office at dawn, warm light through floor-to-ceiling windows, dust drifting in the light. Documentary look, shallow depth of field. Sound: quiet room tone, distant traffic. No music. No dialogue. No on-screen text, no subtitles, no logos.
```

## Sound and words

- Omni adds a soundtrack when the prompt says nothing. For footage under narration, write `No dialogue. No music.` and one sentence of ambience.
- Dialogue: `Clara says: It has to be here.` with no quotation marks (quotes invite burned-in subtitles). One speaker per clip, a line of a few seconds. Mouths often keep moving after the line: cut on the last word.
- On-screen text comes out blurred or misspelt, and only English is evaluated. Add titles, numbers and all Chinese in the edit, and write `No on-screen text, no subtitles, no logos.` Put words in quotation marks only when they must appear on screen, then check every letter.

## Images in: frames or ingredients

- **Frames** (`--video-type frames`, images via `--attach`): lock the first frame, or the first and last. Describe only the path between them ("the camera arcs left and rises to reveal …"), add `One continuous shot, no jump cuts.`, keep it to 10 s or less. For a loop, give the same image at both ends and check the seam.
- **Ingredients** (`--video-type ingredients`): keep a character, product or place the same across clips. Up to 6 images, at most 2 characters with 3 images each, subjects on a plain or cut-out background. Say in one sentence what each image is ("the woman in the first image …"). Bracket tags like `<IMAGE_REF_0>` are retired.
- With an image in, the prompt describes motion only (camera, subject, surroundings) and calls the person "the subject" or "the woman": restating what the image shows confuses the model.
- Without images, keep one character block (name, age, hair, face, clothes, voice) and paste it word for word into every prompt; change only action and setting. Reference images hold a face better than text.

Flow's frames mode has its own Start and End slots, and an upload there first shows an image-rights notice only the person may agree to. `voyager flow --attach` cannot fill those slots yet: for frames, have the person upload them in the page, or try `voyager aistudio` with the images attached (not yet run).

## Edit and extend (Omni in Flow)

- An edit changes one thing and ends with `Keep everything else the same.` Long edit instructions bring changes you did not ask for.
- Extend adds 3–10 s at the end, 30 s in all. It sees only the last 10 s: name again anything from earlier that must come back. Its timestamps start at the new part. It rewrites the last frames of the input, so leave a few seconds of handle and do not cut narration onto the join.
- A clip that came back broken is regenerated, never extended.

## Under narration

- Generate in the delivery shape: `16:9` for YouTube, `9:16` for Shorts. Do not crop one into the other.
- Duration: the narration beat rounded up to a whole second, plus 1 s to trim. Keep clips to 10 s where you can; seconds 11–15 cost double in Flow.
- Clips are 24 fps: the edit conforms them.
- What cuts well: places, objects, products, hands at work, slow camera moves, abstract texture. What looks generated: distant small figures (they warp when upscaled), thrown objects and other physics, fights, crowds, held smiles.
- Draft at 360p with two or three takes, pick, then make the chosen one at 720p or upscale it.

## Blocked

Prompts are refused for realistic well-known people, minors (and in the EEA, Switzerland and the UK, uploaded images of minors), sexual content including kissing, alcohol ads, violence and hate; the refusal does not say which word. On a refusal, drop reference images, rewrite without the trigger, and try at most twice more; then tell the person.

## Check each clip

Before handing a clip on, check: its length matches the request, it has no cuts unless asked, no stray text or subtitles, faces still match the reference, no extra person has appeared, hands are whole, mouths stop when the line does, light does not jump. A clip failing any check is regenerated.
