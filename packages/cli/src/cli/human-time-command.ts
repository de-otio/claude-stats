/**
 * `claude-stats human-time` and `human-time-events`: option checks and printing
 * only.
 * The rule is in `@claude-stats/core/humanTime`.
 */
import { InvalidArgumentError, type Command } from "commander";
import {
  computeHumanTime,
  hasMixedLabels,
  HUMAN_TIME_DEFAULT_CAP_MINUTES,
  toHumanEventFile,
} from "@claude-stats/core/humanTime";
import { readEventFile, readLabelFile, readLocalEvents } from "../humanTime/index.js";
import { Store } from "../store/index.js";
import { t } from "../i18n.js";

function parseDay(value: string): string {
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00Z`) : NaN;
  // The round trip rejects days such as 2026-02-30.
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== value) {
    throw new InvalidArgumentError("Expected a calendar date, YYYY-MM-DD.");
  }
  return value;
}

function parseCap(value: string): number {
  const n = Number(value);
  if (value.trim() === "" || !Number.isFinite(n) || n <= 0) {
    throw new InvalidArgumentError("Expected a number of minutes above 0.");
  }
  return n;
}

function parseTimeZone(value: string): string {
  try {
    return new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone && value;
  } catch {
    throw new InvalidArgumentError("Expected an IANA time zone, for example Europe/Paris.");
  }
}

const collectValues = (value: string, previous: string[] = []): string[] => [...previous, value];

const printJson = (value: unknown): void => {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
};

/**
 * Run `read`, or print why an input file is unusable and return null: no output
 * is better than one that silently misses a computer or a label.
 */
function readInputs<T>(read: () => T): T | null {
  try {
    return read();
  } catch (err) {
    console.error((err as Error).message);
    process.exitCode = 1;
    return null;
  }
}

export function registerHumanTimeCommands(program: Command): void {
  program
    .command("human-time")
    .description(t("cli:commands.humanTime"))
    .requiredOption("--since <date>", t("cli:commands.humanTimeSince"), parseDay)
    .requiredOption("--until <date>", t("cli:commands.humanTimeUntil"), parseDay)
    .option("--cap-minutes <n>", t("cli:commands.humanTimeCap"), parseCap, HUMAN_TIME_DEFAULT_CAP_MINUTES)
    .option("--tz <zone>", t("cli:commands.humanTimeTz"), parseTimeZone)
    .option("--owner <owner>", t("cli:commands.humanTimeOwner"), collectValues)
    .option("--import <file>", t("cli:commands.humanTimeImport"), collectValues)
    .option("--labels <file>", t("cli:commands.humanTimeLabels"))
    .requiredOption("--json", t("cli:commands.humanTimeJson"))
    .action(async (opts: {
      since: string;
      until: string;
      capMinutes: number;
      tz?: string;
      owner?: string[];
      import?: string[];
      labels?: string;
    }) => {
      if (opts.since > opts.until) {
        console.error(t("cli:errors.invalidDateRange", { message: `${opts.since} > ${opts.until}` }));
        process.exitCode = 1;
        return;
      }
      const inputs = readInputs(() => ({
        imported: (opts.import ?? []).map(readEventFile),
        labels: opts.labels ? readLabelFile(opts.labels) : undefined,
      }));
      if (!inputs) return;
      const store = new Store();
      try {
        const local = await readLocalEvents(store, inputs.labels);
        const report = computeHumanTime([local, ...inputs.imported], {
          since: opts.since,
          until: opts.until,
          capMinutes: opts.capMinutes,
          tz: opts.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
          owners: opts.owner ?? [],
        });
        // On stderr, so stdout stays JSON.
        if (hasMixedLabels(report)) console.error(t("cli:errors.humanTimeMixedLabels"));
        printJson(report);
      } finally {
        store.close();
      }
    });

  program
    .command("human-time-events")
    .description(t("cli:commands.humanTimeEvents"))
    // Required: the file is meant to leave this computer, so naming every repo
    // must not be what happens when nobody thought about it.
    .requiredOption("--owner <owner>", t("cli:commands.humanTimeEventsOwner"), collectValues)
    .option("--labels <file>", t("cli:commands.humanTimeLabels"))
    .action(async (opts: { owner: string[]; labels?: string }) => {
      const inputs = readInputs(() => ({ labels: opts.labels ? readLabelFile(opts.labels) : undefined }));
      if (!inputs) return;
      const store = new Store();
      try {
        printJson(toHumanEventFile(await readLocalEvents(store, inputs.labels), opts.owner));
      } finally {
        store.close();
      }
    });
}
