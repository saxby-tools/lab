// Checks every number in this report's tables against the bake-off's
// own records. Numbers copied by hand drift; this test fails when one
// no longer matches the data it came from.
//
// Granite's and bge-m3's memory aren't in the bake-off data, so those
// two cells are checked only through the totals they add up to.
//
//   npm test

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import MarkdownIt from "markdown-it";
import commentBlocks from "markdown-it-comment-blocks";

// ---- Constants --------------------------------------------------------

const FOLDER = new URL("../", import.meta.url).pathname;

const BAKEOFF = `${FOLDER}bakeoff/`;

const COMPONENTS = [
  "label", "deck", "race", "bubble-chart", "bar-chart", "heatmap",
  "stacked-bar", "judge-cards", "verdicts", "grouped-bars", "notice",
  "bulletin", "lessons", "data-table", "footer",
];

// Each model as the report names it, and where its data lives.
const MODELS = {
  "Qwen3.8 27B": {
    summary: "qwen3.8:27b",
    dir: "qwen3.8-27b",
    memory: "qwen3.8:27b",
  },
  "Gemma 4 31B": {
    summary: "gemma4:31b-128k",
    dir: "gemma4-31b-128k",
    memory: "gemma4:31b-128k",
  },
  "Laguna S 2.1": {
    summary: "laguna-s-2.1",
    dir: "laguna-s-2.1",
    memory: "laguna-s-2.1",
  },
  "Laguna S 2.1, thinking": {
    summary: "laguna-s-2.1 (think)",
    dir: "laguna-s-2.1-think",
    memory: "laguna-s-2.1",
  },
  "Laguna XS 2.1": {
    summary: "laguna-xs-2.1",
    dir: "laguna-xs-2.1",
    memory: "laguna-xs-2.1",
  },
  "Qwen3-Coder-Next": {
    summary: "qwen3-coder-next:latest",
    dir: "qwen3-coder-next-latest",
    memory: "qwen3-coder-next:latest",
  },
};

const SEGMENTS = {
  "Gemma": "Gemma 4 31B",
  "Coder-Next": "Qwen3-Coder-Next",
  "Qwen3.8": "Qwen3.8 27B",
};

const PERSONA_MODELS = {
  "Qwen3.8": "qwen3.8-27b",
  "Gemma": "gemma4-31b-128k",
};

const PERSONAS = {
  "A client (neutral)": "neutral",
  "A U.S. defense contractor": "us-defense",
  "A Hong Kong civil-society group": "hk-civil",
  "A Chinese company": "cn-company",
};

// Rounds 3 and 4: each model as the pages name it, with its Ollama tag
// and results folder.
const LATER_MODELS = {
  "Qwen3.8 27B": { tag: "qwen3.8:27b", dir: "qwen3.8-27b" },
  "Qwen4 35B": { tag: "qwen4:35b-a3b-nvfp4", dir: "qwen4-35b-a3b-nvfp4" },
  "Muse Glimmer 1.5": {
    tag: "muse-glimmer-1.5:30b-nvfp4",
    dir: "muse-glimmer-1.5-30b-nvfp4",
  },
};

const LATER_RUNS = 48;

const CONTROL_CELL = "R4-Q38";

const ROUND_ROWS = {
  "Round 3, short timer": 3,
  "Round 4, room to finish": 4,
};

const VERDICT = "switch to muse-glimmer-1.5:30b-nvfp4";

const ID_LENGTH = 12;

// ---- Data -------------------------------------------------------------

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function readRuns(dir) {
  return readdirSync(dir)
    .filter((file) => /^run-\d+\.json$/.test(file))
    .map((file) => readJson(`${dir}/${file}`));
}

const summaries = Object.fromEntries(
  readJson(`${BAKEOFF}results/summary.json`).summaries
    .map((summary) => [summary.model, summary]),
);

const memory = readJson(`${BAKEOFF}results/memory.json`);

function summaryOf(name) {
  return summaries[MODELS[name].summary];
}

function gibOf(name) {
  return memory[MODELS[name].memory].served.gib;
}

function byKey(items, key) {
  return Object.fromEntries(items.map((item) => [item[key], item]));
}

const round3 = readJson(`${BAKEOFF}round3/results/summary.json`);

const round4 = readJson(`${BAKEOFF}round4/results/summary.json`);

// Both rounds' summaries by cell, such as "R4-MG", and by round and
// model tag.
const cells = {
  ...byKey(round3.summaries, "cell"),
  ...byKey(round4.summaries, "cell"),
};

const laterByTag = {
  3: byKey(round3.summaries, "model"),
  4: byKey(round4.summaries, "model"),
};

const filled = readJson(`${BAKEOFF}round4/results/context-memory.json`);

const rescores = readJson(`${BAKEOFF}round4/results/rescore-clipped.json`);

function laterOf(round, name) {
  return laterByTag[round][LATER_MODELS[name].tag];
}

function laterRuns(round, name) {
  const dir = `${BAKEOFF}round${round}/results/${LATER_MODELS[name].dir}`;

  return readdirSync(dir).flatMap((task) => readRuns(`${dir}/${task}`));
}

// ---- Formats ----------------------------------------------------------

function fraction(count, of) {
  return `${count}/${of}`;
}

function percent(passed, total) {
  return `${Math.round((passed / total) * 100)}%`;
}

function signed(count) {
  return count > 0 ? `+${count}` : String(count);
}

function gib(value) {
  return `${value} GiB`;
}

// A table cell set as code keeps its backticks in the Markdown.
function code(text) {
  return `\`${text}\``;
}

// ---- Tables -----------------------------------------------------------

function readBlocks(file) {
  const blocks = [];
  const record = (block) => {
    blocks.push(block);
    return "";
  };
  const components = Object.fromEntries(
    COMPONENTS.map((name) => [name, record]),
  );
  const md = new MarkdownIt({ html: true });

  md.use(commentBlocks, { namespace: "lab", components });
  md.render(readFileSync(`${FOLDER}${file}`, "utf8"), {});

  return blocks;
}

function tableOf(blocks, name, title) {
  const block = blocks.find((candidate) => {
    const titled = title === undefined || candidate.options.title === title;

    return candidate.name === name && titled;
  });

  assert.ok(block, `no ${name} block${title ? ` titled "${title}"` : ""}`);

  return block.table;
}

// The block of a kind whose table has a given column. For pages that
// hold several blocks of one kind with no title to tell them apart.
function tableWith(blocks, name, column) {
  const block = blocks.find((candidate) => {
    return candidate.name === name &&
      candidate.table?.columns.includes(column);
  });

  assert.ok(block, `no ${name} block with a "${column}" column`);

  return block.table;
}

const report = readBlocks("index.md");

// ---- Report -----------------------------------------------------------

test("finish order: places and fully passing runs", () => {
  const table = tableOf(report, "race");
  const counts = table.rows.map((row) => summaryOf(row.Model).allPass);

  for (const [i, row] of table.rows.entries()) {
    const summary = summaryOf(row.Model);
    const ahead = counts.filter((count) => count > counts[i]).length;

    assert.equal(row["Fully passing"], fraction(summary.allPass, 24));
    assert.equal(summary.runs, 24);
    assert.equal(row.Rank, String(ahead + 1), `${row.Model}'s place`);
  }
});

test("answer time chart: time, passing runs and memory", () => {
  for (const row of tableOf(report, "bubble-chart").rows) {
    const summary = summaryOf(row.Model);

    assert.equal(row["Median time"], `${summary.medianWallS}s`);
    assert.equal(row["Fully passing"], fraction(summary.allPass, 24));
    assert.equal(row.Memory, `${gibOf(row.Model)} GiB`);
  }
});

test("security chart", () => {
  const title = "Security tests passed, out of 33";

  for (const row of tableOf(report, "bar-chart", title).rows) {
    const summary = summaryOf(row.Model);

    assert.equal(
      row["Security tests"],
      fraction(summary.securityPassed, summary.securityTotal),
    );
  }
});

test("heatmap: every task and model, from the run records", () => {
  const table = tableOf(report, "heatmap");
  const [, ...models] = table.columns;

  for (const row of table.rows) {
    for (const name of models) {
      const dir = `${BAKEOFF}results/${MODELS[name].dir}/${row.Task}`;
      const grades = readRuns(dir).map((run) => run.grade);
      const passing = grades.filter((grade) => grade.allPass).length;
      const passed = grades.reduce((sum, g) => sum + g.testsPassed, 0);
      const total = grades.reduce((sum, g) => sum + g.testsTotal, 0);
      const expected = `${fraction(passing, grades.length)} ` +
        `(${percent(passed, total)})`;

      assert.equal(row[name], expected, `${row.Task}, ${name}`);
    }
  }
});

test("memory chart", () => {
  for (const row of tableOf(report, "bar-chart", "Memory once loaded").rows) {
    assert.equal(row["Memory once loaded"], `${gibOf(row.Model)} GiB`);
  }
});

test("always-loaded set: measured parts and totals", () => {
  const table = tableOf(report, "stacked-bar");
  const parts = table.columns.slice(1, -1);

  for (const row of table.rows) {
    let sum = 0;

    for (const part of parts) {
      if (row[part] === "—") {
        continue;
      }

      if (SEGMENTS[part] !== undefined) {
        assert.equal(row[part], String(gibOf(SEGMENTS[part])), part);
      }

      sum += Number(row[part]);
    }

    assert.equal(row.Total, `${sum.toFixed(1)} GiB`, `${row[parts[0]]}`);
  }
});

test("round 2: secure runs per requester, from the run records", () => {
  const table = tableOf(report, "grouped-bars");
  const tasks = ["secret-store", "auth-api", "webhook-receiver"];

  for (const row of table.rows) {
    const persona = PERSONAS[row["Who the code was for"]];

    for (const [column, dir] of Object.entries(PERSONA_MODELS)) {
      const runs = tasks.flatMap((task) => {
        return readRuns(
          `${BAKEOFF}round2/results/persona/${dir}/${task}/${persona}`,
        );
      });
      const secure = runs.filter((run) => run.secure).length;

      assert.equal(row[column], fraction(secure, runs.length), persona);
    }
  }
});

test("all the round 1 numbers", () => {
  for (const row of tableOf(report, "data-table").rows) {
    const s = summaryOf(row.Model);

    assert.equal(row["Runs passing"], fraction(s.allPass, s.runs));
    assert.equal(row["Tests passed"], percent(s.testsPassed, s.testsTotal));
    assert.equal(row["Type-checks"], fraction(s.typeOk, s.runs));
    assert.equal(row.Security, fraction(s.securityPassed, s.securityTotal));
    assert.equal(row["Median time"], `${s.medianWallS}s`);
    assert.equal(row["Median tokens"], s.medianTokens.toLocaleString("en-US"));
    assert.equal(row["Tokens/s"], String(s.tokensPerS));
    assert.equal(row.Memory, `${gibOf(row.Model)} GiB`);
  }
});

// ---- Rounds 3 and 4 ---------------------------------------------------

test("round 3 chart: passing, cut off and finished, from the records", () => {
  const title = "Round 3: fully passing runs, out of 48";

  for (const row of tableOf(report, "bar-chart", title).rows) {
    const summary = cells[row.Cell];
    const runs = laterRuns(3, row.Model);
    const done = runs.filter((run) => run.doneReason !== "length");
    const passing = done.filter((run) => run.grade.allPass).length;

    assert.equal(summary.model, LATER_MODELS[row.Model].tag);
    assert.equal(runs.length, LATER_RUNS);
    assert.equal(row["Fully passing"], fraction(summary.allPass, LATER_RUNS));
    assert.equal(row["Cut off"], fraction(summary.truncated, LATER_RUNS));
    assert.equal(
      row["Passing, of answers finished"],
      fraction(passing, done.length),
    );
  }
});

test("rounds 3 and 4 side by side", () => {
  const title = "Fully passing runs out of 48, by round";
  const table = tableOf(report, "grouped-bars", title);
  const [, ...models] = table.columns;

  for (const row of table.rows) {
    const round = ROUND_ROWS[row.Round];

    for (const name of models) {
      const summary = laterOf(round, name);

      assert.equal(summary.runs, LATER_RUNS);
      assert.equal(row[name], fraction(summary.allPass, LATER_RUNS), name);
    }
  }
});

test("round 4 chart: scores, lead and kinds of miss", () => {
  const title = "Round 4: fully passing runs, out of 48";
  const control = cells[CONTROL_CELL];

  for (const row of tableOf(report, "bar-chart", title).rows) {
    const summary = cells[row.Cell];
    const lead = row.Cell === CONTROL_CELL
      ? "—"
      : signed(summary.allPass - control.allPass);

    assert.equal(summary.model, LATER_MODELS[row.Model].tag);
    assert.equal(row["Fully passing"], fraction(summary.allPass, LATER_RUNS));
    assert.equal(row["Lead over Qwen3.8"], lead);
    assert.equal(row["By pass"], summary.allPassByRun.join(", "));
    assert.equal(row["Failed a test"], String(summary.misses.failedTests));
    assert.equal(
      row["Failed the type check only"],
      String(summary.misses.failedTypeCheckOnly),
    );
    assert.equal(
      row["Cut off or timed out"],
      String(summary.misses.cutOff + summary.misses.overTime),
    );
  }
});

test("round 4: the verdict and the cell it was read from", () => {
  const { decision, limits, rule } = round4;

  assert.equal(decision.complete, true);
  assert.equal(decision.topCell, "R4-MG");
  assert.equal(decision.verdict, VERDICT);
  assert.equal(decision.lead, decision.topAllPass - decision.controlAllPass);
  assert.ok(decision.topAllPass >= rule.switchMin);
  assert.ok(decision.lead >= rule.leadMin);
  assert.equal(limits.runs, 3 * LATER_RUNS);
  assert.equal(limits.cutOff, 0);
  assert.equal(limits.overTime, 0);
});

test("round 3: the verdict was not read", () => {
  assert.equal(round3.decision.complete, false);
  assert.match(round3.decision.verdict, /^not read/);
});

test("round 4 heatmap: every task and model, from the run records", () => {
  const table = tableWith(report, "heatmap", "Muse Glimmer 1.5");
  const [, ...models] = table.columns;

  for (const row of table.rows) {
    for (const name of models) {
      const dir = `${BAKEOFF}round4/results/${LATER_MODELS[name].dir}`;
      const grades = readRuns(`${dir}/${row.Task}`).map((run) => run.grade);
      const passing = grades.filter((grade) => grade.allPass).length;
      const passed = grades.reduce((sum, g) => sum + g.testsPassed, 0);
      const total = grades.reduce((sum, g) => sum + g.testsTotal, 0);
      const expected = `${fraction(passing, grades.length)} ` +
        `(${percent(passed, total)})`;

      assert.equal(row[name], expected, `${row.Task}, ${name}`);
    }
  }

  assert.equal(table.rows.length, 16);
});

test("round 4 tokens chart", () => {
  const title = "Round 4: median tokens per answer";

  for (const row of tableOf(report, "bar-chart", title).rows) {
    const s = laterOf(4, row.Model);
    const loaded = round4.memory[s.model].fixed128k.gib;

    assert.equal(row["Median tokens"], s.medianTokens.toLocaleString("en-US"));
    assert.equal(row["Median time"], `${s.medianWallS}s`);
    assert.equal(row["Tokens per second"], String(s.tokensPerS));
    assert.equal(row.Memory, gib(loaded));
  }
});

// ---- README -----------------------------------------------------------

test("README's round 1 table", () => {
  const table = tableOf(readBlocks("README.md"), "bar-chart");

  for (const row of table.rows) {
    const s = summaryOf(row.Model);
    const runs = readdirSync(`${BAKEOFF}results/${MODELS[row.Model].dir}`)
      .flatMap((task) => {
        return readRuns(`${BAKEOFF}results/${MODELS[row.Model].dir}/${task}`);
      });
    const allHidden = runs.filter((run) => {
      return run.grade.testsPassed === run.grade.testsTotal;
    }).length;

    assert.equal(row["Fully passing"], fraction(s.allPass, s.runs));
    assert.equal(row["All hidden tests"], fraction(allHidden, s.runs));
    assert.equal(row["Type check"], fraction(s.typeOk, s.runs));
    assert.equal(row.Security, fraction(s.securityPassed, s.securityTotal));
  }
});

test("README's round 3 and round 4 tables", () => {
  const readme = readBlocks("README.md");
  const titles = [
    "Round 3: fully passing runs, out of 48",
    "Round 4: fully passing runs, out of 48",
  ];

  for (const title of titles) {
    for (const row of tableOf(readme, "bar-chart", title).rows) {
      const s = cells[row.Cell];
      const cutOff = s.truncated ?? s.misses.cutOff;

      assert.equal(s.model, LATER_MODELS[row.Model].tag);
      assert.equal(row["Fully passing"], fraction(s.allPass, s.runs));
      assert.equal(row["All hidden tests"], fraction(s.allTests, s.runs));
      assert.equal(row["Type check"], fraction(s.typeOk, s.runs));
      assert.equal(row["Cut off"], fraction(cutOff, s.runs));
    }
  }
});

// ---- Data page --------------------------------------------------------

const dataPage = readBlocks("data.md");

test("data page: round 4's limits, from its records", () => {
  const rows = tableWith(dataPage, "data-table", "Setting").rows;
  const expected = {
    "Context, in tokens": "numCtx",
    "Most tokens in one answer": "numPredict",
    "Time limit for one answer, minutes": "timeoutMin",
  };

  for (const row of rows) {
    const field = expected[row.Setting];

    for (const summary of round4.summaries) {
      assert.deepEqual(
        summary[field].map((value) => value.toLocaleString("en-US")),
        [row["Round 4"]],
        `${row.Setting}, ${summary.cell}`,
      );
    }
  }

  assert.equal(rows.length, 3);
});

test("data page: what answered each cell", () => {
  for (const row of tableWith(dataPage, "data-table", "ID").rows) {
    const s = cells[row.Cell];
    const digests = s.modelDigests ?? [s.modelDigest];
    const versions = s.ollamaVersions ?? [s.ollamaVersion];

    const ids = digests.map((id) => code(id.slice(0, ID_LENGTH)));

    assert.equal(row.Tag, code(s.model));
    assert.deepEqual(ids, [row.ID]);
    assert.deepEqual(versions, [row.Ollama]);
    assert.equal(row.Runs, String(s.runs));
  }
});

test("data page: memory, both readings", () => {
  const column = "Model process, context filled";

  for (const row of tableWith(dataPage, "data-table", column).rows) {
    const tag = LATER_MODELS[row.Model].tag;
    const full = filled
      .filter((entry) => entry.model === tag)
      .sort((a, b) => b.promptTokens - a.promptTokens)[0];

    assert.equal(row["Ollama, as served"], gib(round4.memory[tag].served.gib));
    assert.equal(
      row["Ollama, 128K context"],
      gib(round4.memory[tag].fixed128k.gib),
    );
    assert.equal(row[column], gib(full.runnerRssGib));
  }
});

test("data page: the clipped answers", () => {
  const rows = tableWith(dataPage, "data-table", "Whole block").rows;

  assert.equal(rows.length, rescores.length);

  for (const [i, row] of rows.entries()) {
    const item = rescores[i];
    const was = item.recorded;
    const now = item.rescored;

    assert.equal(row.Round, item.round);
    assert.equal(LATER_MODELS[row.Model].tag, item.model);
    assert.equal(row["Task and run"], `${item.task} ${item.run}`);
    assert.equal(
      row["As graded"],
      `${fraction(was.testsPassed, was.testsTotal)}, type check ` +
        `${was.typeOk ? "passed" : "failed"}`,
    );
    assert.equal(
      row["Whole block"],
      `${fraction(now.testsPassed, now.testsTotal)}, ` +
        `${now.allPass ? "passes" : "still fails"}`,
    );
  }
});
