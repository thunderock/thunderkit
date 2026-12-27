// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFallbackGuard } from "../../opencode/bridge/fallback-guard.js";

const SESSION = "ses_walk";

/** A guard whose stops, toasts and sent prompts are recorded. */
function guarded() {
  /** @type {string[]} */ const interrupted = [];
  /** @type {string[]} */ const shown = [];
  /** @type {string[]} */ const logged = [];
  /** @type {string[]} */ const sent = [];
  const guard = createFallbackGuard({
    interrupt: async (sessionID) => { interrupted.push(sessionID); },
    show: async (message) => { shown.push(message); },
    log: (message) => logged.push(message),
    leadMs: 100,
  });
  /** oh-my-openagent's promptAsync, recording the model of each prompt it sends. */
  const promptAsync = guard.sending(async (/** @type {any} */ input) => {
    sent.push(`${input.body.model.providerID}/${input.body.model.modelID}`);
    return { data: {} };
  });
  return { guard, interrupted, shown, logged, sent, promptAsync };
}

/** The 1.x event of a step on a model. @param {string} model "provider/model" */
const step = (model) => {
  const [providerID, modelID] = model.split("/");
  return { type: "message.updated", properties: { info: { id: `msg_${modelID}`, sessionID: SESSION, role: "assistant", providerID, modelID } } };
};
/** The 1.x status of OpenCode's retry, due `inMs` from now. @param {number} inMs */
const retry = (inMs) => ({ type: "session.status", properties: { sessionID: SESSION, status: { type: "retry", attempt: 1, message: "Rate limit exceeded", next: Date.now() + inMs } } });
const idle = { type: "session.idle", properties: { sessionID: SESSION } };

/**
 * A model refuses: its step, then OpenCode's retry scheduled two seconds on.
 * @param {ReturnType<typeof createFallbackGuard>} guard @param {string} model
 */
const refuse = (guard, model) => {
  guard.event(step(model));
  guard.event(retry(2_000));
};

/**
 * oh-my-openagent stops the session and prompts it on the next model, which OpenCode then runs.
 * @param {ReturnType<typeof guarded>} run @param {string} model "provider/model"
 */
const fallBack = async (run, model) => {
  run.guard.event(idle);
  const [providerID, modelID] = model.split("/");
  await run.promptAsync({ path: { id: SESSION }, body: { model: { providerID, modelID }, parts: [{ type: "text", text: "Answer." }] } });
  run.guard.prompt(SESSION);
};

/** Let the guard's stop finish: it shows the error once the session is stopped. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a walk whose models all refuse ends before OpenCode's retry, with an error naming each model once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const run = guarded();
  const { guard, interrupted, shown, logged } = run;
  guard.prompt(SESSION);
  refuse(guard, "scripted/m1");
  t.mock.timers.tick(5_000);
  assert.deepEqual(interrupted, [], "the head's refusal starts no walk: oh-my-openagent may still fall back");
  for (const model of ["backup/b1", "scripted/m2"]) {
    await fallBack(run, model);
    refuse(guard, model);
    t.mock.timers.tick(1_000);
    assert.deepEqual(interrupted, [], `oh-my-openagent's next prompt is awaited after ${model} refuses`);
  }
  await fallBack(run, "backup/b2");
  refuse(guard, "backup/b2");
  t.mock.timers.tick(1_899);
  assert.deepEqual(interrupted, []);
  t.mock.timers.tick(1);
  assert.deepEqual(interrupted, [SESSION], "the turn ends before OpenCode's retry asks backup/b2 again");
  await settle();
  const message = "oh-my-openagent's runtime fallback is spent: tried scripted/m1, backup/b1, scripted/m2, backup/b2; none answered";
  assert.deepEqual(shown, [message]);
  assert.ok(logged.some((line) => line.includes(message)));
  assert.deepEqual(run.sent, ["backup/b1", "scripted/m2", "backup/b2"]);
});

test("a walk oh-my-openagent stops after fewer attempts than the chain has ends at the next refusal", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const run = guarded();
  run.guard.prompt(SESSION);
  refuse(run.guard, "scripted/m1");
  await fallBack(run, "backup/b1");
  refuse(run.guard, "backup/b1");
  // Its attempts spent after one fallback, oh-my-openagent sends no prompt: OpenCode's retry is due in two seconds.
  t.mock.timers.tick(2_000);
  assert.deepEqual(run.interrupted, [SESSION]);
  await settle();
  assert.deepEqual(run.shown, ["oh-my-openagent's runtime fallback is spent: tried scripted/m1, backup/b1; none answered"]);
});

test("oh-my-openagent's prompt on a model that already refused in the turn is not sent, and the turn ends", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const run = guarded();
  run.guard.prompt(SESSION);
  refuse(run.guard, "scripted/m1");
  await fallBack(run, "backup/b1");
  refuse(run.guard, "backup/b1");
  await fallBack(run, "scripted/m1");
  assert.deepEqual(run.sent, ["backup/b1"], "scripted/m1 is not asked twice");
  assert.deepEqual(run.interrupted, [SESSION]);
  await settle();
  assert.deepEqual(run.shown, ["oh-my-openagent's runtime fallback is spent: tried scripted/m1, backup/b1; none answered"]);
});

test("a refusal during a walk whose retry has no time ends the turn at once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const run = guarded();
  run.guard.prompt(SESSION);
  refuse(run.guard, "scripted/m1");
  await fallBack(run, "backup/b1");
  run.guard.event(step("backup/b1"));
  run.guard.event({ type: "session.status", properties: { sessionID: SESSION, status: { type: "retry", attempt: 1, message: "Rate limit exceeded" } } });
  assert.deepEqual(run.interrupted, [SESSION]);
});

test("the end of a run or oh-my-openagent's next prompt ends the wait for it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const run = guarded();
  run.guard.prompt(SESSION);
  refuse(run.guard, "scripted/m1");
  await fallBack(run, "backup/b1");
  refuse(run.guard, "backup/b1");
  run.guard.event(idle);
  t.mock.timers.tick(10_000);
  await fallBack(run, "scripted/m2");
  refuse(run.guard, "scripted/m2");
  const [providerID, modelID] = ["backup", "b2"];
  await run.promptAsync({ path: { id: SESSION }, body: { model: { providerID, modelID } } });
  t.mock.timers.tick(10_000);
  assert.deepEqual(run.interrupted, []);
});

test("a prompt of anyone else starts a new turn: its first refusal is left to oh-my-openagent", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const run = guarded();
  run.guard.prompt(SESSION);
  refuse(run.guard, "scripted/m1");
  await fallBack(run, "backup/b1");
  refuse(run.guard, "backup/b1");
  run.guard.prompt(SESSION);
  refuse(run.guard, "scripted/m1");
  t.mock.timers.tick(10_000);
  assert.deepEqual(run.interrupted, [], "the new turn has not walked: OpenCode's retry or oh-my-openagent's fallback goes on");
  await fallBack(run, "backup/b1");
  assert.deepEqual(run.sent, ["backup/b1", "backup/b1"], "a model of an earlier turn is asked again in a new one");
});

test("a session whose agent has no fallback keeps OpenCode's retry of its model", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const run = guarded();
  run.guard.prompt(SESSION);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    refuse(run.guard, "scripted/m1");
    t.mock.timers.tick(3_000);
  }
  assert.deepEqual(run.interrupted, []);
  assert.deepEqual(run.shown, []);
});

test("a run that answers after a refusal ends the turn: oh-my-openagent's next prompt on that model goes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const run = guarded();
  run.guard.prompt(SESSION);
  refuse(run.guard, "scripted/m1");
  // OpenCode's retry of scripted/m1 answers and the run ends with todos left.
  run.guard.event({ type: "message.updated", properties: { info: { ...step("scripted/m1").properties.info, time: { created: 1, completed: 2 }, finish: "stop" } } });
  run.guard.event(idle);
  // oh-my-openagent's todo continuation prompts the session on the model of its last message.
  await run.promptAsync({ path: { id: SESSION }, body: { model: { providerID: "scripted", modelID: "m1" } } });
  run.guard.prompt(SESSION);
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(run.sent, ["scripted/m1"]);
  assert.deepEqual(run.interrupted, []);
  assert.deepEqual(run.shown, []);
});

test("a refusal after an answer keeps the turn: a model that refused in it is not asked again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const run = guarded();
  run.guard.prompt(SESSION);
  refuse(run.guard, "scripted/m1");
  await fallBack(run, "backup/b1");
  // backup/b1 answers one step, then refuses the next.
  run.guard.event({ type: "message.updated", properties: { info: { ...step("backup/b1").properties.info, time: { created: 1, completed: 2 }, finish: "tool-calls" } } });
  refuse(run.guard, "backup/b1");
  await fallBack(run, "scripted/m1");
  assert.deepEqual(run.sent, ["backup/b1"], "scripted/m1 is not asked twice");
  assert.deepEqual(run.interrupted, [SESSION]);
});

test("oh-my-openagent's prompts on a model outside a refused turn go as they are", async () => {
  const run = guarded();
  await run.promptAsync({ path: { id: "ses_child" }, body: { model: { providerID: "scripted", modelID: "m1" } } });
  await run.promptAsync({ path: { id: "ses_child" }, body: { model: { providerID: "scripted", modelID: "m1" } } });
  assert.deepEqual(run.sent, ["scripted/m1", "scripted/m1"]);
  assert.deepEqual(run.interrupted, []);
});

test("the guard passes every event on to oh-my-openagent's hook, and forgets a deleted session", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const run = guarded();
  /** @type {string[]} */ const seen = [];
  const hook = run.guard.events(({ event }) => { seen.push(event.type); });
  run.guard.prompt(SESSION);
  hook({ event: step("scripted/m1") });
  hook({ event: retry(2_000) });
  await fallBack(run, "backup/b1");
  hook({ event: step("backup/b1") });
  hook({ event: retry(2_000) });
  hook({ event: { type: "session.deleted", properties: { info: { id: SESSION } } } });
  t.mock.timers.tick(10_000);
  assert.deepEqual(seen, ["message.updated", "session.status", "message.updated", "session.status", "session.deleted"]);
  assert.deepEqual(run.interrupted, []);
});

test("a disposed guard ends its waits: no session is stopped once the bridge shuts down", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const run = guarded();
  run.guard.prompt(SESSION);
  refuse(run.guard, "scripted/m1");
  await fallBack(run, "backup/b1");
  refuse(run.guard, "backup/b1");
  run.guard.dispose();
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(run.interrupted, []);
  assert.deepEqual(run.shown, []);
});

/**
 * A model refuses and OpenCode decides on its retry, due `delay` on as the provider asked (`retry-after-ms`), after the
 * guard's `retry` hook. @param {ReturnType<typeof guarded>} run @param {string} model @param {number} delay
 * @returns {number} how long from now the retry is due
 */
const refuseAt = (run, model, delay) => {
  run.guard.event(step(model));
  const decided = { sessionID: SESSION, attempt: 1, decision: { retry: true, delay } };
  run.guard.retry(decided);
  const due = /** @type {number} */ (decided.decision.delay);
  run.guard.event(retry(due));
  return due;
};

test("a refusal during a walk whose provider asks a retry at once still waits for oh-my-openagent's next prompt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const run = guarded();
  run.guard.prompt(SESSION);
  assert.equal(refuseAt(run, "scripted/m1", 0), 0, "the head's refusal keeps OpenCode's retry: oh-my-openagent may not fall back");
  for (const model of ["backup/b1", "scripted/m2"]) {
    await fallBack(run, model);
    assert.equal(refuseAt(run, model, 0), 2_000, `OpenCode's retry of ${model} is put off`);
    // oh-my-openagent stops the session before it prompts the next model.
    t.mock.timers.tick(50);
    await settle();
    assert.deepEqual(run.interrupted, [], `the walk goes on after ${model} refuses`);
  }
  await fallBack(run, "backup/b2");
  const due = refuseAt(run, "backup/b2", 50);
  t.mock.timers.tick(due - 100);
  await settle();
  assert.deepEqual(run.sent, ["backup/b1", "scripted/m2", "backup/b2"]);
  assert.deepEqual(run.interrupted, [SESSION], "the spent walk ends before OpenCode's retry asks backup/b2 again");
  assert.deepEqual(run.shown, ["oh-my-openagent's runtime fallback is spent: tried scripted/m1, backup/b1, scripted/m2, backup/b2; none answered"]);
});

test("OpenCode's retry stays its own outside a walk, and when it is due late enough or not made", () => {
  const run = guarded();
  run.guard.prompt(SESSION);
  /** @param {{ retry: boolean, delay?: number }} decision */
  const decide = (decision) => {
    const decided = { sessionID: SESSION, decision };
    run.guard.retry(decided);
    return decided.decision;
  };
  assert.deepEqual(decide({ retry: true, delay: 0 }), { retry: true, delay: 0 }, "no turn");
  run.guard.event(step("scripted/m1"));
  run.guard.event(retry(2_000));
  assert.deepEqual(decide({ retry: true, delay: 10 }), { retry: true, delay: 10 }, "a refusal without a walk");
  run.guard.fallback(SESSION, "backup/b1");
  assert.deepEqual(decide({ retry: true, delay: 5_000 }), { retry: true, delay: 5_000 });
  assert.deepEqual(decide({ retry: false }), { retry: false });
  assert.deepEqual(decide({ retry: true }), { retry: true, delay: 2_000 }, "a retry without a delay during a walk");
});
