// Bake-off round 4 memory check. Fills a model's context with filler
// text, not a task, and reads how much memory Ollama reports for the
// loaded model. Round 3 showed memory grows with the tokens in play,
// so the token limit has to be set from a measurement, not a guess.
//
//   deno run -A --no-config --no-lock round4/context-memory.ts \
//     131072 qwen4:35b-a3b-nvfp4
//
// The first argument is num_ctx; the rest are model tags, run one at a
// time. Results go to round4/results/context-memory.json.
//
// Licence: AGPL-3.0-or-later.

// ---- Constants --------------------------------------------------------

const ROOT = new URL(".", import.meta.url).pathname;

const OUT = `${ROOT}results/context-memory.json`;

const OLLAMA = "http://127.0.0.1:11434";

const GIB = 1024 ** 3;

const KIB_PER_GIB = 1024 ** 2;

const RUNNER = "ollama runner --model ";

const REQUEST_TIMEOUT_MS = 20 * 60_000;

const CALIBRATION_LINES = 500;

// Shares of num_ctx to fill, smallest first, so a size that will not
// fit shows up before the largest one is tried.
const FILL_SHARES = [0.4, 0.85];

const FILLER_WORDS = [
  "harbour",
  "ledger",
  "quartz",
  "meadow",
  "copper",
  "lantern",
  "orchard",
  "signal",
];

// ---- Types ------------------------------------------------------------

interface ChatResponse {
  prompt_eval_count?: number;
  error?: string;
}

interface LoadedModel {
  name: string;
  size: number;
  context_length?: number;
  runner?: string;
}

interface Reading {
  model: string;
  numCtx: number;
  lines: number;
  promptTokens: number;
  loadedGib: number;
  runnerRssGib: number;
  contextLength: number | null;
  runner: string | null;
  error: string | null;
}

// ---- Requests ---------------------------------------------------------

function filler(lines: number): string {
  const out: string[] = [];

  for (let i = 0; i < lines; i += 1) {
    const first = FILLER_WORDS[i % FILLER_WORDS.length];
    const second = FILLER_WORDS[(i * 3 + 1) % FILLER_WORDS.length];

    out.push(`Entry ${i}: the ${first} sits beside the ${second}.`);
  }

  return out.join("\n");
}

async function fill(
  model: string,
  numCtx: number,
  lines: number,
): Promise<ChatResponse> {
  const body = {
    model,
    stream: false,
    keep_alive: "5m",
    options: { num_ctx: numCtx, num_predict: 1 },
    messages: [
      { role: "user", content: `${filler(lines)}\n\nReply with OK.` },
    ],
  };

  try {
    const res = await fetch(`${OLLAMA}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    return await res.json() as ChatResponse;
  } catch (error) {
    return { error: String(error) };
  }
}

async function loadedModel(model: string): Promise<LoadedModel | null> {
  const res = await fetch(`${OLLAMA}/api/ps`);
  const data = await res.json() as { models?: LoadedModel[] };
  const models = data.models ?? [];

  return models.find((entry) => entry.name === model) ?? null;
}

// Ollama's own figure is an estimate that does not move with the
// context, so the runner process's resident memory is read as well.
async function runnerRssGib(model: string): Promise<number> {
  const ps = new Deno.Command("ps", { args: ["-axo", "rss=,command="] });
  const { stdout } = await ps.output();
  const lines = new TextDecoder().decode(stdout).split("\n");
  const line = lines.find((entry) => entry.includes(RUNNER + model));

  if (line === undefined) {
    return 0;
  }

  const kib = Number(line.trim().split(/\s+/)[0]);

  return Math.round((kib / KIB_PER_GIB) * 10) / 10;
}

async function unload(model: string): Promise<void> {
  await fetch(`${OLLAMA}/api/generate`, {
    method: "POST",
    body: JSON.stringify({ model, keep_alive: 0 }),
  });

  await new Promise((resolve) => setTimeout(resolve, 5000));
}

// ---- Measuring --------------------------------------------------------

async function tokensPerLine(model: string, numCtx: number): Promise<number> {
  const response = await fill(model, numCtx, CALIBRATION_LINES);
  const tokens = response.prompt_eval_count ?? 0;

  if (tokens === 0) {
    throw new Error(`calibration failed: ${response.error ?? "no count"}`);
  }

  return tokens / CALIBRATION_LINES;
}

async function readOne(
  model: string,
  numCtx: number,
  lines: number,
): Promise<Reading> {
  const response = await fill(model, numCtx, lines);
  const entry = await loadedModel(model);

  return {
    model,
    numCtx,
    lines,
    promptTokens: response.prompt_eval_count ?? 0,
    loadedGib: Math.round(((entry?.size ?? 0) / GIB) * 10) / 10,
    runnerRssGib: await runnerRssGib(model),
    contextLength: entry?.context_length ?? null,
    runner: entry?.runner ?? null,
    error: response.error ?? null,
  };
}

async function measure(model: string, numCtx: number): Promise<Reading[]> {
  const readings: Reading[] = [];
  const perLine = await tokensPerLine(model, numCtx);

  for (const share of FILL_SHARES) {
    const lines = Math.floor((numCtx * share) / perLine);
    const reading = await readOne(model, numCtx, lines);

    readings.push(reading);
    console.log(JSON.stringify(reading));

    if (reading.error !== null) {
      break;
    }
  }

  await unload(model);

  return readings;
}

async function main(): Promise<void> {
  const numCtx = Number(Deno.args[0]);
  const models = Deno.args.slice(1);
  const readings: Reading[] = [];

  for (const model of models) {
    readings.push(...await measure(model, numCtx));
  }

  await Deno.mkdir(`${ROOT}results`, { recursive: true });
  await Deno.writeTextFile(OUT, JSON.stringify(readings, null, 2) + "\n");
}

if (import.meta.main) {
  await main();
}
