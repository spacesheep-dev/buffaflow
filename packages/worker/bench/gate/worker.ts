// Where a step's time goes in a Durable Object on Cloudflare: the run object writes its journal, then calls the host.
// A DO's outgoing messages wait until its writes before them are durable (the output gate), so a call made right after
// a write pays for that write's durability; a call to an object placed elsewhere pays the distance. Each case, n times
// on one new object, the cases taken in turn so drift falls on all alike (ms, on the object's clock, which moves on
// I/O only: every span here ends in I/O):
//   call        a host call, no write before it
//   writeCall   a one-row write, then a host call (the run object's step)
//   sync        a one-row write, then storage.sync(): the durability wait alone
//   peer        a call to another object, no write before it
//   together    the host call sent, then the write, then its answer awaited: the two overlap
//   togetherNext  as together, then a second host call once the answer is in: does that one wait for the write?
// GET /gate?n=20 answers {colo, cases: {name: [ms…]}}.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

interface Env {
  HOST: Service<GateHost>;
  GATE: DurableObjectNamespace<GateObject>;
}

/** A host that answers a step at once, as the bench's does. */
export class GateHost extends WorkerEntrypoint<Env> {
  async step(key: string): Promise<{ done: { outputs: { key: string } } }> {
    return { done: { outputs: { key } } };
  }
}

/** About a journal line's size: a step's launch or end. */
const BODY = "x".repeat(600);

export class GateObject extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;
  private seq = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec("CREATE TABLE IF NOT EXISTS journal (seq INTEGER PRIMARY KEY, body TEXT NOT NULL)");
  }

  private write(): void {
    this.sql.exec("INSERT INTO journal (seq, body) VALUES (?, ?)", ++this.seq, BODY);
  }

  async ping(): Promise<number> {
    return 1;
  }

  async probe(n: number): Promise<{ cases: Record<string, number[]> }> {
    const peer = this.env.GATE.getByName(`peer-${this.ctx.id.toString()}`);
    const cases: Record<string, number[]> = { call: [], writeCall: [], sync: [], peer: [], together: [], togetherNext: [] };
    // Warm each path once, untimed: the first contacts are the cold rows' business, not these.
    await this.env.HOST.step("warm");
    await peer.ping();
    this.write();
    await this.ctx.storage.sync();
    for (let i = 0; i < n; i++) {
      let t0 = Date.now();
      await this.env.HOST.step(`c${i}`);
      cases.call!.push(Date.now() - t0);

      this.write();
      t0 = Date.now();
      await this.env.HOST.step(`w${i}`);
      cases.writeCall!.push(Date.now() - t0);

      this.write();
      t0 = Date.now();
      await this.ctx.storage.sync();
      cases.sync!.push(Date.now() - t0);

      t0 = Date.now();
      await peer.ping();
      cases.peer!.push(Date.now() - t0);

      t0 = Date.now();
      const answer = this.env.HOST.step(`t${i}`);
      this.write();
      await answer;
      cases.together!.push(Date.now() - t0);

      t0 = Date.now();
      const first = this.env.HOST.step(`n${i}`);
      this.write();
      await first;
      await this.env.HOST.step(`n${i}b`);
      cases.togetherNext!.push(Date.now() - t0);
    }
    return { cases };
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname !== "/gate") return new Response("not found", { status: 404 });
    const n = Math.min(Math.max(Number(url.searchParams.get("n") ?? 20) || 20, 1), 200);
    // A new object each GET, so one GET's writes don't sit in front of the next's.
    const obj = env.GATE.getByName(`gate-${crypto.randomUUID()}`);
    try {
      const out = await obj.probe(n);
      const cf = (req as Request & { cf?: { colo?: string } }).cf;
      return Response.json({ ...out, colo: cf?.colo ?? null });
    } catch (err) {
      return Response.json({ error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
