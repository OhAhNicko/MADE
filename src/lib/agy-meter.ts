import type { TerminalBackend } from "../types";

export interface AgyReading {
  model?: { id: string; effort?: string };
  percentLeft?: number;
  window?: number;
  remaining?: number;
  rateLimitWeekly?: number;
  rateLimitFiveHour?: number;
  rateLimitPool?: number;
}

/** Antigravity's title command receives the statusLine JSON on stdin.
 * Forward only the fields used for ownership and meters. Never forward the
 * raw payload (account email, paths, conversation title, etc.) into the PTY.
 * https://antigravity.google/docs/cli/statusline/ */
export function agyTitleCommand(backend: TerminalBackend, marker: string) {
  if (!/^made-[a-zA-Z0-9-]{1,60}-$/.test(marker)) throw new Error("Invalid pane marker");
  const python = backend === "windows" ? "python" : "python3";
  const script = [
    "import json,sys",
    "p=json.load(sys.stdin)",
    "m=p.get('model') or {}",
    "c=p.get('context_window') or {}",
    "q=p.get('quota') or {}",
    "b=[[k,v.get('remaining_fraction'),v.get('reset_time'),v.get('reset_in_seconds')] for k,v in q.items() if isinstance(v,dict) and not v.get('disabled')]",
    "s=[m.get('id') or m.get('display_name'),m.get('effort'),c.get('context_window_size'),c.get('used_percentage'),c.get('remaining_percentage'),b]",
    "print('" + marker + "'+(p.get('conversation_id') or '')+json.dumps(s,separators=(',',':')))",
  ];
  return python + ' -c "' + script.join("; ") + '"';
}

function inRange(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max;
}

// Bucket names describe the model group and window. Never infer window
// length from a reset countdown or treat a count as a percentage.
function readQuota(sample: AgyReading, buckets: unknown[]) {
  const name = sample.model?.id.toLowerCase() ?? "";
  const group = /gemini|orchestrator/.test(name) ? "gemini"
    : /claude|sonnet|opus|haiku|anthropic|gpt|openai/.test(name) ? "3p" : undefined;
  const groups = new Map<string, AgyReading>();
  for (const row of buckets) {
    if (!Array.isArray(row)) continue;
    const [key, fraction, reset, seconds] = row;
    if (typeof key !== "string" || !inRange(fraction, 1)) continue;
    if (typeof reset === "string" && Date.parse(reset) <= Date.now()) continue;
    if (typeof seconds === "number" && seconds <= 0) continue;
    const id = key.toLowerCase().replace(/_/g, "-");
    const period = /(?:^|-)(weekly|5h)$/.exec(id);
    const pool = period ? id.slice(0, period.index) : id;
    const values = groups.get(pool) ?? {};
    const used = Math.round((1 - fraction) * 10000) / 100;
    if (period?.[1] === "weekly") values.rateLimitWeekly = used;
    else if (period?.[1] === "5h") values.rateLimitFiveHour = used;
    else values.rateLimitPool = used;
    groups.set(pool, values);
  }
  const exact = group && groups.get(group);
  if (exact) Object.assign(sample, exact);
  else if (groups.size === 1) {
    const [pool, values] = [...groups][0];
    if (group && (pool === "3p" || pool === "gemini") && pool !== group) return;
    Object.assign(sample, values);
  }
}

export function parseAgyReading(raw: string): AgyReading | undefined {
  let fields: unknown;
  try { fields = JSON.parse(raw); } catch { return; }
  if (!Array.isArray(fields) || fields.length !== 6) return;
  const [id, effort, size, used, left, buckets] = fields;
  const sample: AgyReading = {};
  // Display names can contain spaces. They are never used as shell arguments.
  if (typeof id === "string" && id.length > 0 && id.length <= 160 && !/[\x00-\x1f]/.test(id)) {
    sample.model = { id };
    if (typeof effort === "string" && /^[a-z0-9-]{1,24}$/i.test(effort)) sample.model.effort = effort;
  }
  if (inRange(left, 100)) sample.percentLeft = left;
  else if (inRange(used, 100)) sample.percentLeft = 100 - used;
  if (Number.isSafeInteger(size) && size > 0) {
    sample.window = size;
    if (sample.percentLeft !== undefined) sample.remaining = Math.round(size * sample.percentLeft / 100);
  }
  if (Array.isArray(buckets)) readQuota(sample, buckets);
  return sample;
}
