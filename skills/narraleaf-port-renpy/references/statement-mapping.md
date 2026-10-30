# Ren'Py statements → NarraLeaf `.story`

Defaults that hold for most games. Before you rely on a row form, check it with `story_command
{token:"/…"}` - the catalogue is generated from the code Studio runs and wins over this table.
Measure anything visual once in a scratch scene before you generate thousands of rows.

## Parsing

- Parse every `.rpy` under `game/` into an IR of blocks with their indentation: labels, say
  statements, `show/hide/scene`, `with`, `play/stop/queue/voice`, `pause`, `menu` with options and
  their conditions, `if/elif/else`, `jump/call/return`, `$` one-liners and `python:` blocks, `window`
  statements, `nvl` statements. Count anything you do not recognise and drive that count to zero
  before generating; an unknown line is a silent hole in the port.
- A `label` may take parameters and be called with arguments: `label achievement(who):` called as
  `call achievement ("4") from _call_achievement_1`. The space before the bracket and the trailing
  `from <name>` clause (Ren'Py's own save-compatibility marker) are both legal and both common -
  accept them, keep the arguments, and drop the `from` clause. Such a label is usually a routine
  that grants an achievement or sets a flag per argument, not a scene.
- Expand `call` the way the game uses it: a called label that returns is usually a shared routine -
  inline it, or give it its own scene and call it with `/jump 'Scene' return`, which comes back to the
  row after it when that scene ends. A plain `/jump` back is wrong as soon as two places call it.
- Walk the IR with a **stage model** (what each tag shows, with which attributes, at which
  transform) so every generated row knows the state it changes. Most mapping bugs are state bugs.

## Dialogue

| Ren'Py | `.story` | Notes |
|---|---|---|
| `e "Hello."` | `Eileen: Hello.` (dialogue row) | speaker = the merged Studio character |
| `"Narration."` | narration row | |
| `extend " more"` | append to the previous line's text | the click between the two parts is lost - `.story` has no wait inside a line; count them and log it (`log_note`) |
| `e "…" (multiple=2)` | the lines one after another, as separate rows | Ren'Py shows the speakers side by side at once; `.story` has no such form - log each (`log_note`) |
| `nvl` mode | `/nvl` block | check `story_command /nvl` |
| `"???" "…"` before a name is known | `/rename` the character, then dialogue | not a second character - but prove which character it is from the voice takes first, and check it is not several (`characters-and-voice.md`) |
| a speaker variable whose display name is empty | narration rows in that mode's dialogue look | not a character (`characters-and-voice.md`) |
| text tags `{w}`, `{p}`, `{nw}` | drop `{w}` and `{nw}`; write `{p}` as a line break, `\n` | `.story` has no inline pause (Studio sets those in its editor): the waits are lost, and a `{nw}` line now waits for a click - log each line (`log_note`) |
| `{color=#f00}`, `{b}`, `{i}` | the same tags in `.story` text: `{color=#f00}…{/color}` is read as written (`story_show` prints it back as `{color #f00}`), `{b}…{/b}`, `{i}…{/i}` | close each tag on the same line; `{/color}` etc. as in Ren'Py |
| `{size}`, `{font}`, `{u}`, `{s}`, `{a=…}` | not expressible in `.story` text | strip them; log what styling was lost |
| `[var]` interpolation | not expressible in `.story` text: an inline variable is inserted in Studio's editor | write the line without it and log scene, line and variable (`log_note`) for the author |

Keep the speaker's Ren'Py `Character` arguments (`who_color`, `window_background`, `what_prefix`
quotes, `ctc`) for the interface step; they are not story rows.

## Stage

| Ren'Py | `.story` | Notes |
|---|---|---|
| `scene bg room` | `/bg room` **and** `/hide` every object still shown | Ren'Py's `scene` clears the layer; Studio's `/bg` does not |
| `scene black` / `scene white` | `/bg` with a solid colour, or a 1x1 asset | |
| `show eileen happy` (cast sprite) | first time `/show Eileen <pose>`, then `/char Eileen <pose>` | pose = resolved image (see "Image attributes") |
| `show cg01` (anything else) | `/image` declare + `/show <name>`; later images on the same tag `/swap` | one stage object per Ren'Py tag |
| `show x at left` | placement on `/show`, or `/transform` after it | `references/positions-and-atl.md` |
| `hide x` | `/hide x` | |
| `show x behind y`, `zorder` | `/front` on the one that must be on top | |
| `with dissolve` / `Dissolve(t)` / `fade` | the row's transition params (`t=fade d=…` on `/bg`, `in=fade d=…` on `/show`) | a `with` after several statements applies to all of them: put the transition on each row it covers. A `/show` with `pos=` drops its `in=` (one preset per row): for `show x at left with dissolve`, declare a picture in place (`/image … pos=left`) and `/show <name> in=fade`; a character takes either `pos=` or `in=fade` on its `/show`, then `/transform` |
| `with vpunch` / `hpunch` | a short `/transform camera` shake | |
| `window show` / `window hide` | usually nothing | Studio shows the dialogue box with lines; verify once in a playtest |
| `pause 1.5` | `/wait 1.5` | |
| `pause` (no time) | `/wait click` form | |

## Image attributes

Ren'Py picks the image for `show <tag> <attrs>` like this, and the converter must do the same:

1. **Required** = the attributes written in the statement. **Optional** = the attributes the tag
   currently shows (kept unless the new ones replace them).
2. Candidates = images of that tag whose attributes are all in required ∪ optional and that contain
   every required attribute.
3. Choose the candidate with the most attributes. A tie is an error in Ren'Py; log it.
4. A `-attr` in the statement removes that attribute from optional first.
5. If the game installs `config.adjust_attributes` for the tag, its function rewrites the attribute
   set between steps 1 and 2 - typically swapping a costume attribute for whatever a `persistent`
   flag says. Run the same rewrite in the converter; the script's own spelling is not what the
   player sees.

Attribute names carry no meaning you can rely on: they are the author's shorthand, and bare numbers
(`show a1 0`) are attributes like any other, not indices or frame numbers. Group by tag, enumerate
the combinations that exist, and let the author name the poses if they want names.

Without step 1's optional set, a large fraction of `show` statements in a typical game resolve to the
wrong or no image. Record unresolvable statements with their line numbers.

## Sound and video

| Ren'Py | `.story` | Notes |
|---|---|---|
| `play music "x.ogg" fadein 1` | `/bgm x fade=1` | `bgm` is the reserved music object name |
| `stop music fadeout 2` | `/stop bgm fade=2` | |
| `play sound "x.ogg"` | `/sound x` | |
| `queue music` | the next `/bgm` after the current one ends, or a loop setting | check `story_command /bgm` |
| `voice "v001.ogg"` | nothing in text; link the take with `voice_link` afterwards | match by scene + line order |
| `renpy.movie_cutscene("op.webm")` | `/play op` (waits by default) | |
| `show movie_tag` (a `Movie` image) | `/vfx <video> name=…` + `/show …`, or `/play … wait=false hide=false` | looping overlays; masks need baking (assets chapter) |
| `stop music` in a scene whose music started in an earlier scene | `/stop bgm` still works; Dev Mode may warn that nothing played *in this scene* | |

## Flow and data

| Ren'Py | `.story` | Notes |
|---|---|---|
| `label x:` | a scene, or a `/label` inside one | |
| `jump x` | `/jump 'Scene'` or `/goto label` | |
| `call x` | `/jump 'Scene' return` | the called label is its own scene; play continues after the row when that scene ends |
| `menu:` with options | `/menu` with indented options | an option's `if` has no `.story` spelling (Studio sets option conditions in its editor): put two `/menu` rows, with and without the option, under `/if` / `? else`, or ask the author (`decision_ask`) |
| `if / elif / else` | `/if` blocks | port the expression; the story expression language is documented in `narraleaf-make-game` |
| `$ x = True`, `$ x += 1` | `/set`, `/inc`, `/dec`, `/toggle` | |
| `$ persistent.x = True` | `/set` on the persistent variable | |
| `return` at a route's end | `/ending <name>` | |
| a final label that rolls credits and `jump`s back to the title screen | `/ending <name>` at that jump | an ending without a `return`; anything after the jump is unreachable |
| `renpy.notify("…")` in a screen action or interface code | Post Notification (`blueprint.game.postNotification`, the text on its `message` pin) in that widget's, page's or the global blueprint | |
| `$ renpy.notify("…")` in a label | no direct row: a `/note` row with the text, listed in "Needs the author" | a story row's blueprint cannot use Post Notification: Studio keeps every Game node out of it (no host API there), so a `/blueprint` row with that node does not build |
| `$ achievement.grant("X")` | a `/blueprint` row running the achievements plugin's unlock node (story-format, "A row that runs a blueprint"); a `/note` row only when there is no such plugin | list the note rows in "Needs the author" |
| other `python` | decide per block; log each | |

## Splitting and naming

Name scenes after the chapter and part (`Chapter 3 · 02`), keep a source map (scene → Ren'Py file and
line range) in the log, and keep scene ids in a file so a re-apply targets the same scene. A
regenerated source carries no anchors, so applying it replaces every row of the scene with a new one:
the translations and voice takes linked to the old rows are orphaned together
(`localization/orphan`, `voice/orphan`). Regenerate only before translating and linking voice; after
that, edit from `story_show` with the anchors kept.
