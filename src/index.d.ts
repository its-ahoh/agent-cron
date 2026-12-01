// Types for the library entry (src/index.js).

export interface Store {
  /** The data folder. */
  readonly dir: string;
  /** Run `fn` holding the write lock. Everything inside commits together or not at all. */
  tx<T>(fn: () => T): T;
  /** A small key-value space for the program's own notes (for example a heartbeat). Null when unset. */
  getMeta(key: string): string | null;
  setMeta(key: string, value: string | number | null): void;
  close(): void;
}

export interface Agent {
  name: string;
  command: string;
  cwd: string | null;
  connected: number;
}

export interface Timer {
  id: number;
  agent: string;
  name: string | null;
  kind: 'once' | 'every' | 'cron';
  /** every: interval in ms; cron: the expression. */
  spec: string | null;
  /** cron only: the time zone its clock is read in; null = this machine's. */
  tz: string | null;
  next_due_at: number;
  prompt: string;
  status: 'active' | 'paused' | 'done' | 'expired' | 'cancelled';
  created_at: number;
}

export interface NewTimer {
  agent: string;
  prompt: string;
  name?: string;
  kind?: 'once' | 'every' | 'cron';
  spec?: string;
  tz?: string;
  /** When it first fires. Default: now. For cron, pass `nextCron(spec, now, tz)`. */
  nextDueAt?: number;
  check?: string;
  expiresAt?: number;
  maxFires?: number;
  maxAttempts?: number;
}

export interface Event {
  id: number;
  agent: string;
  /** "timer" for an event a timer added. */
  source: string;
  source_id: string;
  timer_id: number | null;
  /** The name of the timer it came from, or the title it was pushed with. */
  title: string | null;
  prompt: string;
  context: string | null;
  status: string;
  attempts: number;
  created_at: number;
}

export interface TakenEvent extends Event {
  /** The time a timer event was meant to fire; null for events that did not come from a timer. */
  due_at: number | null;
}

/** Open (and create or upgrade) the data folder. Default: $AGENT_CRON_HOME or ~/.agent-cron. */
export function openStore(dir?: string): Store;
export function connectAgent(store: Store, agent: { name: string; command: string; cwd?: string | null; timeoutMs?: number | null }, now?: number): Agent;
export function addTimer(store: Store, timer: NewTimer, now?: number): Timer;
/** Timers that can still fire, oldest first. `all` includes finished ones. */
export function listTimers(store: Store, filter?: { agent?: string | null; all?: boolean }): Timer[];
/** Stop a timer for good. False when it was already finished or unknown. */
export function cancelTimer(store: Store, id: number): boolean;
/** Add an event to the inbox. Null when the same (agent, source, sourceId) is already there. */
export function pushEvent(store: Store, event: { agent: string; prompt: string; source?: string; sourceId?: string; title?: string; context?: string; maxAttempts?: number }, now?: number): Event | null;

/** Move due timers into the inbox. Starts nothing. */
export function fireDueTimers(store: Store, now?: number): Promise<{ fired: number; skipped: number; expired: number; stale: number }>;
/** Hand the waiting events of one agent to the caller and close them. Each is handed out once. */
export function takeEvents(store: Store, agent: string, now?: number): TakenEvent[];
/** Delete finished events, timers, runs and history older than `before`. Waiting work is kept. */
export function cleanFinished(store: Store, options?: { before?: number; failed?: boolean }): { events: number; timers: number; runs: number; history: number; runIds: number[] };
/** The full once-a-minute step of the service: settle runs, fire timers, wake agents, run hooks. */
export function tick(store: Store, options?: { now?: number; wait?: boolean }): Promise<{ fired: number; skipped: number; expired: number; stale: number; runs: number[]; hooks: number }>;

/** Throws when the 5-field expression is not valid. */
export function parseCron(expr: string): unknown;
/** First matching minute strictly after `after`, on the clock of `tz` (default: this machine's). */
export function nextCron(expr: string, after?: number, tz?: string | null): number;
/** Returns `tz`, or throws when it is not a known time zone name. */
export function checkZone(tz: string): string;
/** "90s", "30m", "1h30m" -> milliseconds. */
export function parseDuration(text: string): number;
