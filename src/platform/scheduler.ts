import { Cron } from "croner";
import type { CronTaskSpec, PlatformContext } from "./plugin.js";

export class Scheduler {
  private readonly tasks: { ctx: PlatformContext; spec: CronTaskSpec; running: boolean }[] = [];
  private readonly jobs: Cron[] = [];

  constructor(private readonly inFlightTasks: Set<Promise<unknown>>) {}

  register(ctx: PlatformContext, specs: readonly CronTaskSpec[]): void {
    for (const spec of specs) this.tasks.push({ ctx, spec, running: false });
  }

  start(): void {
    if (this.jobs.length) return;
    for (const registration of this.tasks) {
      const { ctx, spec } = registration;
      const log = ctx.logger.child({ taskName: spec.name });
      const job = new Cron(spec.cron, { timezone: "Asia/Shanghai" }, async () => {
        if (registration.running) {
          log.warn("Skipped overlapping scheduled task");
          return;
        }
        registration.running = true;
        const task = Promise.resolve().then(() => spec.run(ctx));
        this.inFlightTasks.add(task);
        try {
          await task;
        } catch (err) {
          log.error({ err }, "Scheduled task failed");
        } finally {
          this.inFlightTasks.delete(task);
          registration.running = false;
        }
      });
      this.jobs.push(job);
    }
  }

  stop(): void {
    for (const job of this.jobs) job.stop();
    this.jobs.length = 0;
  }
}
