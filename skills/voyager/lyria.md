# Writing Lyria music prompts

Read this before sending a prompt to Lyria through `voyager flowmusic` or `voyager aistudio --model lyria-3.5`. Lyria takes one prompt and returns one track: nearly everything you control is in the prompt text. Rules below come from Google's Lyria guides and from runs measured in December 2026.

## Pick the place

| Need                                                                                        | Use                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fix one section, extend, change style, stems, WAV/M4A, A/B takes                            | `flowmusic`: chat edits plus Remix (Extend, Replace, Cover). Each generation gives two takes. On Google AI Ultra: 30,000 credits a month, about 5 per song.                                                                                   |
| One self-contained track for a script or batch, with the lyrics and section labels returned | `aistudio --model lyria-3.5`: one shot, no edits afterwards, never saved by AI Studio (the JSON says `ephemeral: true`).                                                                                                                      |
| A cue shorter than about 45 s that must land on its length                                  | An AI Studio Clip model (fixed 30 s), or cut a longer take. Lyria 3.5 turns "30 seconds" into about 60, and Flow Music's Producer ignores the length line on both instruments (live 2026-12-10: 30 s asked, 62 s from 3.5, 104 s from 3 Pro). |

In Flow Music, Ghostwriter (`--lyrics`) only writes lyrics: with your own `Lyrics:` block it has nothing to do.

## Prompt order

Write the parts in this order, each one present:

1. **Style**: one lead genre, with an era or place when it matters ("1960s French yé-yé pop", "90s boom-bap").
2. **Mood**: one or two adjectives (dreamy, ominous, triumphant).
3. **Instruments by name**: "warm Fender Rhodes", "nylon-string guitar".
4. **Tempo and key as numbers**: `92 BPM`, `in D minor`. One tempo for the whole track.
5. **Vocals or none**: sex, range, timbre, language ("Female alto, warm, close-miked, English"). For no vocals write exactly `Instrumental only, no vocals.` and add no lyrics.
6. **Structure** (required, or the song drifts): an arrow outline `[Intro] -> [Verse 1] -> [Chorus] -> [Bridge] -> [Outro]`, or time ranges `[0:00 - 0:12] Intro: …`. The last section says how it ends.
7. **Lyrics** last, under a `Lyrics:` heading, one bare tag per section (`[Verse 1]`, `[Chorus]`), backing vocals and ad-libs in parentheses `(moving on)`. Or, to have Lyria write them, give the story and the hook: "The lyrics describe …; the chorus line is …".

Section tags are bare names (`[Chorus]`); the delivery and any stop or drop go in that section's description.

Production words that work: "clean mix", "high-quality production", "vintage recording", "spacious reverb", "close-miked", "sidechained". Name at most two of brand, era and playing technique, or Lyria falls back to generic. Heavy styles take "clean" or "polished".

Lyria 3.5 has no negative prompt: describe the sound you want ("sparse", "steady energy", "no prominent lead melody"). `Instrumental only, no vocals.` is the one exclusion it obeys.

## Blocked

Lyria refuses prompts that name a singer, band or song, or contain existing lyrics, and sometimes refuses original lyrics too (`PROHIBITED_CONTENT`, more often on long requests). On a refusal, rewrite before sending again: proper nouns out, the sound described, the request shorter.

## Language

The prompt's language is the language that gets sung: write musical directions in English and the lyrics in the target language. Officially supported: English, German, Spanish, French, Hindi, Japanese, Korean, Portuguese. Chinese is not on the list: tell the person and listen before using it. Japanese lyrics come out best in hiragana, with a half-width space before は, long vowels spelled out (るうる, not ルール), and no full-width spaces or ellipses.

## Length and timing

- State the target length and make the last timestamp equal it ("A 2-minute track … [1:45 - 2:00] Outro: …").
- Treat Lyria 3.5 timestamps as order and proportion: the first two section changes land within about a second, later ones drift by up to ten. Cut points that matter go on the first sections, each at least 10 s long.
- Mark the energy curve per section with `Intensity: n/10`.
- After a run, measure the file: trim near-silence at the head (about 1 s) and tail (2 s, once 12 s), even out loudness (peaks hit full scale), and if the tempo reads double or half the request, regenerate or treat it as double-time. Over 15 % off the target length: regenerate or cut.

## Music under a video

- A **bed** is music under narration: instrumental, and say "sits beneath narration, no prominent lead melody, low energy, no dramatic transitions". Lyria has no ducking: lower the bed under speech in the edit, or use Flow Music stems.
- One long track for a whole film. Separately generated pieces will not share key, tempo or arrangement; to change a part, Replace or Extend it in Flow Music.
- End on purpose: "End on a resolved chord, not a fade", or "a single sustained hit" for a logo.
- Beat-synced cuts: pick a tempo where 60 × fps / BPM is a whole number of frames (30 fps: 75, 90, 100, 120; 25 fps: 75, 100, 125).
- Loops: no loop control. Ask for "loopable, steady energy, no dramatic peaks" and cut the loop yourself.
- A frame from the film as an image input steers the mood; the prompt still carries style, tempo, instruments and vocals.
- Generate two or three takes and choose by length error, whether the ending resolves, and stray vocals.

## Consistency across tracks

There is no saved singer or seed that repeats a track. Keep one voice description and reuse it word for word; in Flow Music, put fixed voice, language and tempo in Customize Producer → Instructions, and switch Memories off for a new project.
