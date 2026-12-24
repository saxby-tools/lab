#  Saxby lab

The tests, harnesses and raw results behind the Saxby lab reports, and
the Eleventy site that publishes them at
<https://saxby-tools.github.io/lab/>. [Saxby](https://github.com/saxby-tools/saxby)
is a local-first router for language models; the lab is where its
model choices get tested against evidence instead of intuition.

The README is the site's front page, written for readers. This file is
for whoever does the work: how a report comes to be, the rules it
follows, and the decisions already made with their reasons. Everything
above "Working on the maintainer's machine" holds for any checkout.

##  Who does what

Niko brings the raw ideas. He is a web developer, not a researcher,
and has not done research to an academic standard before. The
session's job is to shepherd an idea into a study that would hold up
to someone who has: to turn a hunch into a question, a question into
a design, and a design into a report, and to teach the method as it
goes, one step at a time, in plain words, when the step comes up.

What that means in practice:

- **An idea arrives rough.** "I want to see if X is any good" is a
  complete brief. Do not ask for a hypothesis, a metric or a bar; shape
  them from the idea and offer them back for a yes or a correction.
  The first reply to a new idea is the shaped question, what it would
  take to answer it, and what the bar might be, in his words. Not
  code.
- **He owns the parts that are his to own:** what decision the report
  informs, what the pass bar is, what "good" means to him, which
  options are worth the hardware time, and every label title. Put
  those to him as choices with a recommendation first.
- **The session owns the method:** hypotheses stated so they can be
  wrong, controls, seeds, blinding, pinning, scoring, intervals, what
  counts as post hoc, how a number earns its place on a page. Decide
  these and say why in a sentence; do not ask him to choose between
  methods he has not met.
- **Explain each step the first time it matters,** in a line or two
  tied to the thing in front of him: why the bar is written before
  the run, what a control is for, why three seeds and not one, why a
  threshold is not tuned after seeing the data, why a follow-up is a
  new round. Then move on. No lecture, no glossary up front, no
  jargon without the plain word beside it.
- **Push back when the idea will not yield a clean answer,** and say
  what would. A report that cannot fail is not worth the night. If
  he hears the concern and still wants it, run it as asked and say
  what it will and will not show.
- **Protect the rigour he cannot yet check himself.** He will not
  notice a leaked test, a control that was skipped, a number quoted
  from memory, or a post hoc cell presented as planned. The session
  is the one who would, so it must.
- **His questions are never off protocol.** When he asks whether a
  rating should be objective or personal, or what a word means, that
  is the shepherding working. Answer it and carry on.

##  Layout

```
README.md                  the front page; lists every report
AGENTS.md                  this file
reports/NNN-slug/          one folder per report, numbered in order
  index.md                 the report, in Markdown; the site builds it
  README.md                results table, what's here, how to rerun,
                           corrections, known gaps
  data.md                  versions, methods, record fields, what was
                           checked, and every change since recording
  preregistration.md       the rules set before any run, dated
  checks/*.test.js         every number on the pages, checked against
                           the data
  <harness>/               scripts, inputs and results, as they ran
  *.11tydata.json          the site's settings for that report
site/                      layouts, components, styles; see
                           site/README.md
.scratch/report-NNNN/      throwaway homes, logs, keys; never built,
                           never committed
```

Code is AGPL-3.0-or-later; reports, docs and recorded data are
CC BY-SA 4.0. `LICENSE-DATA` says exactly which files that covers.
Every script carries a one-line licence note.

##  How a report happens

**Is it worth a report?** A report earns its number when all of these
hold. Walk a new idea through them with Niko rather than handing him
the list; if one does not hold, say which and what would make it
hold. Until then it is a note, a probe or an issue, not a report.

- It informs a decision someone is about to make: which model gets a
  job, whether a harness is good enough to move to.
- It asks one question that an objective score can answer: hidden
  tests, a string match on a gold answer, a count. No model grades
  anything; where a human judges, the packet is blind and the key is
  kept outside the repo until the ratings are in.
- A pass bar can be written down before the first run, in the asker's
  own words, and the verdict read from one named cell.
- It runs on owned hardware in about a night, with versions that can
  be pinned, and someone else can rerun it from this repo.
- The things it compares see the same inputs. Report 002 fed every
  setup the same corpus and the same 240 queries.

**Preregister first.** `preregistration.md` is committed before the
first run and says when it was written. It holds the research
question, hypotheses, the decision rule, the metric, the design, the
corpus, the runs, and the versions pinned. Anything decided after that
commit goes under a "Decided after the plan" heading, dated. A
follow-up round gets its own dated section there, a lab issue, and its
own cells; it never edits the verdict the first round read.

**Name it for the red box, with the preregistration.** The label is
a red box: `number` in the corner, `top` above a rule, `word` in the
big type, and `bottom`, always "Test with great care". It is the
first thing a reader sees and the last thing that should move, so
the title is chosen when the plan is, not when the write-up is.
Report 002 was named "the memory recall test" late; the box could
not hold it, and the site work drifted around a title that was never
going to fit. The rules are in `site/README.md`: `word` is one short
word, at most eight letters, set as large as the box allows and never
wrapped ("Bake-off" is the widest that has fit); `top` is a short
phrase of about sixteen letters at most, in small capitals; the title
never contains "test"; keep it light. Propose three in the box's
shape and let Niko pick. He approves every title, the one thing in
this repo not on autopilot. Shapes that have worked:

| Top | Word | Report |
| --- | --- | --- |
| The MacBook | Bake-off | 001 |
| Memory | Recall | 002 |
| A sense of | Time | 003 |

A technical or loaded phrase goes in the heading under the box, not
on it. "Time perception" names a field of psychology, and a model
reading a note perceives nothing, so the box says "A sense of time"
and the heading says what was done.

**The bar is 90, and the metric moves, not the bar.** Niko's bars
come from grade school: 90 and up is an A. The decision rule's three
bands are the grades: 90 or better is a go, between 70 and 90 is
inconclusive, 70 or worse is a fail. Every report uses the same
bands, so a reader can compare reports and a bar is never read as a
grade of the research. When a case looks too hard for 90, such as a
question the model cannot answer from what it is given, do not curve
the bar. Ask what the decision needs and score that instead: for a
sender whose time zone is unknown, the score is how often the model
asks, and 90 applies to it. Claude proposes the bar and the metric
with the resolution the design has (30 fixtures over three seeds
resolve about five points either way, so a bar within five of the
expected result needs more fixtures), and Niko confirms in his own
words; those words go in the preregistration. Thinking stays off
unless the decision is about thinking: the fast path is what ships.

**Run it so it can be checked.** Each cell builds its index or
environment from empty. Every record names what answered it: model
tag, model digest, server version. Every setup also gets a control
that must score 100, such as asking for the exact text it stored;
when a control fails, that failure explains more than the cell does,
so report it. Three seeds or runs, with the seed-to-seed spread
quoted. Isolate harnesses in containers or throwaway homes under
`.scratch/report-NNNN/`, never in a real install.

**A blind packet comes with a form.** When a human rates replies, do
not hand Niko a Markdown file and a line format. Serve the packet on
localhost, one reply per screen with the questions under it, number
keys for the answers, every answer saved as it is clicked, and the
page resuming at the first unrated reply. It writes the ratings file
in the format the scorer already reads and never loads the key.
Report 004's `collaborator/rate.py` is the pattern: standard library,
one file, bound to `127.0.0.1`. Start it for him and give him the
address before the ratings are needed, not after.

**Write it in four files.** `index.md` opens with the label, a deck
that states the answer, a chart and the table, then why, how, what the
numbers say, the limits, and what the author takes from it. `README.md`
has the results table, the folder tree, the rerun steps, a Corrections
section and the known gaps. `data.md` has the versions, how each cell
was measured, the record fields, what was checked, the setup's known
limits and a dated "Changes since recording" list. `checks/*.test.js`
reads every number the pages quote from the scorer's summary and
fails on any that differs.

**Publish.** `npm test`, `npm run build`, commit per file group, push
to `main`, tag the report `report-NNN`, add it to the README's report
table. Every gap found and not fixed becomes an issue labelled
`known-gap`; a follow-up round becomes an issue too. Nothing stays as
a TODO in a file.

**Afterwards, nothing changes silently.** A fix after publication goes
in that report's Corrections with a date, and in `data.md`'s change
list. A retitle gets the same. The folder name and the address never
change.

##  Commands

```bash
npm ci                 # exact versions; scripts are not run on install
npm test               # site tests and every report's checks
npm run build          # Eleventy, into _site/
npm run serve          # the site with reload
```

Each report's harness has its own rerun steps in its README, usually a
`run.sh` with one target per stage. Reruns overwrite the results
folder on purpose: the committed files are the record, and git shows
what moved.

##  Writing

- Markdown first. Every page must read plainly on GitHub, so no front
  matter: a page's layout, address and title come from
  `eleventy.config.js` and the `*.11tydata.json` files. Site features
  go in `<!-- lab:name {...} -->` comment blocks, which GitHub hides.
  `site/README.md` lists the blocks.
- AP style, a 9th-grade reading level, 80 columns in prose and code.
  Numbers go in tables, not sentences, and a table whose first column
  is a cell id is checked by the tests. Use a plain label in the first
  column only for a table the checks should not read.
- The red-box label: `word` is one short word, never "test", kept
  lighthearted. The heading inside the block can say more. **Every
  label title needs Niko's approval before it ships.**
- A report says what it does not show, in its own section, before it
  says what the author takes from it.
- Dates are local time, AP style: "Oct. 30, 2026". A run that crosses
  midnight says so.

##  Code

- Hard 80 columns. Constants at the top. Functions in call order, none
  called before it is defined. One condition per line. Filenames use
  dots or hyphens, never underscores.
- Host scripts are Python 3 standard library or Node 20 with the dev
  dependencies in `package.json`, pinned exact. A harness that needs
  more runs in a container with the versions written in its README.
- Tests sit in `checks/` and run with `node --test`; they need no
  daemon, no model and no network.
- Conventional commits with the report number or `site` as the scope:
  `data(002)` for results, `feat(002)` for harness code, `docs(002)`
  for the pages, `docs(readme)` for the front page, `build(site)` for
  the build. One commit per file group; files that cannot work apart
  go together. A commit never rewrites a published result; a redo adds
  the new rows and `data.md` says what the old ones were.

##  Decisions already made

Settled with reasoning attached. Changing one is fine; bring evidence
against the reasoning, not a preference.

**Rules before runs.** Report 001's first round had no decision rule
written first; its second round did, and the difference in how the
result could be read is why everything since preregisters.

**The data holds the numbers; the pages quote them.** A number on a
page that the checks cannot find in the scorer's output is a bug, not
a rounding choice. Where a page rounds, the check rounds the same
way; report 002 rounds half to even on both sides so Python and
JavaScript agree.

**Items as returned, not deduplicated.** Recall counts the first k
items the tool hands the agent, whatever they are: sessions, rows or
chunks. That is what the agent sees. Collapsing repeats is reported as
a post hoc line, never as the headline.

**Controls run every time.** An exact-text control that scores 100
proves the index works, so what follows is about the question asked.
Report 002's OpenClaw control scored 56, and that number explained
the whole result.

**A follow-up round is a new round.** It is preregistered in a dated
section, gets its own cells and issue, and is added to the report
under its own heading. The original verdict stays as read.

**Every record names what answered it.** Model tag, digest and server
version travel with each run, from report 001's issue 1, where a
model tag alone could not say which weights ran.

**Anything a human judged is in the repo,** or the report says it is
not. Report 001 lost one judge's write-up and says so.

**Rating happens in a form, not a file.** Report 004's packet sat for
days as 120 entries in a Markdown file; a one-reply-at-a-time page
with number keys got it rated. The chore is the blocker, so remove
the chore.

**A limit carried over from an earlier round is a choice, and the
first answers get read.** Report 001's round 3 made its tasks harder,
left thinking on and kept round 1's cap of 24,576 tokens per answer.
Two of three models were cut off on about half their runs, 12 hours
of the Mac were spent, and the verdict could not be read. The warning
was in the first answer, which used half the cap. So a token, context
or time limit goes in the plan with its reason, any limit that could
decide the result is put to Niko with the hours the run will cost
before it starts, and the first few answers are checked against the
limits before a long run is left alone.

**A long run is started so it outlives the session.** Round 4 of
report 001 died mid-answer when the session that launched it ended.
Start a run of more than a few minutes detached, keep its process id
under `.scratch/report-NNNN/`, and make every runner skip what is
already saved, so a restart redoes nothing.

**Follow-up questions are preregistered with a hypothesis, including
the one you expect to be wrong.** Report 002's round 4 predicted no
change and was wrong by 22 points; that is the useful outcome.

**Missing exemplars, not thresholds.** When a setup misroutes or
misses, look for the input the test did not cover before reaching for
a tunable. The same rule as in Saxby.

**Scratch is throwaway and outside the build.** `.scratch/report-NNNN`
holds homes, logs, probes and blind-packet keys. The build ignores it;
git never sees it. A key moves into the repo only after the ratings
are in.

**The site is plain Markdown plus comment blocks.** Eleventy 3 with
EJS layouts and the lab's own `markdown-it-comment-blocks` package,
four dev dependencies in all. A site change never changes a number: the
numbers live in data and are test-guarded, so a restyle is never a
research question.

**Tags are fixed versions.** `report-NNN` marks what was published; a
link can point at it; corrections are dated lines on top.

**Canary strings in task files.** Each task's code and tests carry
the canary from the README so trainers can leave them out. It only
works when honoured, so new rounds use new tasks anyway.

**Support happens on GitHub issues only.** Bugs found in other
projects are filed on their trackers, with the measured effect and a
link back, once the maintainer has said to.

---

##  Working on the maintainer's machine

**This section describes one setup and is not a constraint on a
contribution.** It is here because a session started from this folder
runs on that machine, where mistakes have cost real data.

- Apple Silicon M5 Max, 128 GiB, macOS 26, a GPU wired ceiling of
  96 GiB. Ollama on `127.0.0.1:11434` with `bge-m3`; Saxby on
  `127.0.0.1:11435` with `gemma4:31b-128k` as the default model, and a
  raw model name passes straight through.
- **Never touch the production agents or their config:** OpenClaw's
  Aster (`~/.openclaw/`, the gateway on `:18789`), Open WebUI, or
  Saxby's own config. A harness gets its own home under
  `.scratch/report-NNNN/` and its own ports, config path and state
  dir; report 002's `openclaw.py` shows the pattern.
- **Kill by PID only.** Never `pkill` or `killall` by pattern; one bad
  pattern took Docker Desktop down. Stop containers by id.
- **GPU jobs are capped and run one model at a time** where the design
  allows. An uncapped job once panicked the kernel. Check for stray
  containers before a launch; six of them sharing one model timed out
  an extraction in report 002.
- zsh has `noclobber` set: `>` will not overwrite, use `>|`, and `>>`
  refuses a file that does not exist yet, so `touch` log files before
  a background chain appends to them. Commit with explicit pathspecs.
- Hermes cells run in the pinned `nousresearch/hermes-agent` image
  with the harness folder mounted at `/work` and a scratch home at
  `/opt/data`; it reaches Ollama as `host.docker.internal`.
- This repo is on autopilot: commit, push, merge, open and close
  issues, and change settings without asking. Two exceptions: a label
  title needs Niko's approval, and anything that leaves the repo, such
  as an issue on another project's tracker, is asked about first.
