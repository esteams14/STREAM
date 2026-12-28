// Redeploys active servers one at a time. The queue is kept in the database so it survives refreshes and restarts.
export class MassRedeploy {
  constructor({ bots, store, pollMs = 10000, timeoutMs = 20 * 60000 }) { Object.assign(this, { bots, store, pollMs, timeoutMs, job: null, busy: false }); }

  async init() {
    await this.store.pool.query("CREATE TABLE IF NOT EXISTS bot_mass_job (id int PRIMARY KEY, data text NOT NULL)");
    const { rows } = await this.store.pool.query("SELECT data FROM bot_mass_job WHERE id = 1");
    this.job = rows[0] ? JSON.parse(rows[0].data) : null;
    this.run();
  }

  save() { return this.store.pool.query("INSERT INTO bot_mass_job (id, data) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET data = $1", [JSON.stringify(this.job)]); }

  async action(name) {
    const open = this.job && ["running", "paused"].includes(this.job.state);
    if (name === "start") {
      if (open || this.starting || this.job?.items.some((i) => i.state === "deploying")) throw Object.assign(new Error("A mass redeployment is already in progress."), { status: 409 });
      this.starting = true;
      try {
        const items = (await this.store.listAll())
          .filter((b) => b.appName && b.phoneNumber && !b.stoppedByUser && !["stopped", "unassigned", "expired"].includes(b.status))
          .map((b) => ({ id: b.id, name: b.userConfig?.SERVER_NAME || b.label, state: "pending", tries: 0 }));
        this.job = { state: "running", items };
      } finally { this.starting = false; }
    } else if (!open) throw Object.assign(new Error("No mass redeployment is in progress."), { status: 409 });
    else if (name === "pause") this.job.state = "paused";
    else if (name === "resume") this.job.state = "running";
    else if (name === "cancel") {
      this.job.state = "cancelled";
      for (const i of this.job.items) if (i.state === "pending") i.state = "cancelled";
    }
    await this.save();
    this.run();
    return this.job;
  }

  async run() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (;;) {
        const job = this.job;
        // A deployment already in progress is always followed to its end, even when paused or cancelled.
        const item = job?.items.find((i) => i.state === "deploying") || (job?.state === "running" && job.items.find((i) => i.state === "pending"));
        if (!item) break;
        await this.one(item);
        await this.save();
      }
      if (this.job?.state === "running") { this.job.state = "completed"; await this.save(); }
    } catch (err) { console.error("[mass-redeploy]", err.message); }
    finally { this.busy = false; }
  }

  async one(item) {
    try {
      if (item.state !== "deploying") {
        item.state = "deploying"; item.tries++;
        await this.save();
        const bot = await this.store.get(item.id);
        await this.bots.redeployBot(bot.uid, bot.id);
      }
      const end = Date.now() + this.timeoutMs;
      while (Date.now() < end) {
        const { phase, lastError } = await this.store.get(item.id);
        if (phase === "running") { item.state = "done"; return; }
        if (phase === "failed" || phase === "stopped") throw new Error(lastError || "Deployment failed.");
        await new Promise((r) => setTimeout(r, this.pollMs));
      }
      // Not retried: the build may still be running.
      item.tries = 2;
      throw new Error("Timed out.");
    } catch (err) {
      item.error = err.message;
      item.state = item.tries < 2 && this.job.state !== "cancelled" ? "pending" : "failed";
    }
  }
}
