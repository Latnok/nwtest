import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createTriageServer } from "./server.mjs";

const manualReview = { status: "manual_review", topic: null, draft: null };

async function startServer(t, model) {
  const server = createTriageServer(model);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const url = `http://127.0.0.1:${server.address().port}/api/triage`;
  return async (body) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal: AbortSignal.timeout(2_000),
    });
    return { status: response.status, body: await response.json() };
  };
}

test("POST /api/triage with the supplied model", async (t) => {
  const post = await startServer(t);

  for (const body of [
    "", "{", '{"text":', "null", "[]", '"text"', "42", "false", "{}",
    '{"text":null}', '{"text":42}', '{"text":false}', '{"text":[]}',
    '{"text":{}}', '{"text":""}', '{"text":" \\n\\t "}',
  ]) {
    await t.test(`rejects invalid input ${JSON.stringify(body)}`, async () => {
      assert.deepEqual(await post(body), {
        status: 400,
        body: { status: "invalid_input" },
      });
    });
  }

  for (const [text, topic] of [
    ["Когда доставка?", "delivery"],
    ["Какая стоимость?", "pricing"],
    ["Здравствуйте", "other"],
  ]) {
    await t.test(`returns ready for ${topic}`, async () => {
      assert.deepEqual(await post(JSON.stringify({ text })), {
        status: 200,
        body: {
          status: "ready",
          topic,
          draft: "Спасибо за обращение. Уточним детали заявки.",
        },
      });
    });
  }

  for (const marker of ["[timeout]", "[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
    await t.test(`returns manual_review for ${marker}`, async () => {
      assert.deepEqual(await post(JSON.stringify({ text: marker })), {
        status: 200,
        body: manualReview,
      });
    });
  }

  await t.test("accepts another request after model failures", async () => {
    const response = await post(JSON.stringify({ text: "Доставка" }));
    assert.equal(response.status, 200);
    assert.equal(response.body.status, "ready");
    assert.equal(response.body.topic, "delivery");
  });
});

test("validates the complete model response", async (t) => {
  const invalidOutputs = [
    undefined, null, { topic: "other", draft: "Answer" },
    "null", "[]", '"text"', "42", "{}",
    '{"draft":"Answer"}', '{"topic":"refund","draft":"Answer"}',
    '{"topic":"other"}', '{"topic":"other","draft":null}',
    '{"topic":"other","draft":42}', '{"topic":"other","draft":[]}',
    '{"topic":"other","draft":""}', '{"topic":"other","draft":" \\t "}',
  ];
  for (const output of invalidOutputs) {
    await t.test(`rejects model output ${JSON.stringify(output)}`, async (t) => {
      const post = await startServer(t, async () => output);
      assert.deepEqual(await post('{"text":"Hello"}'), {
        status: 200,
        body: manualReview,
      });
    });
  }

  await t.test("does not pass through extra model fields", async (t) => {
    const post = await startServer(t, async () => JSON.stringify({
      status: "untrusted", topic: "other", draft: "Answer", extra: "ignored",
    }));
    assert.deepEqual(await post('{"text":"Hello"}'), {
      status: 200,
      body: { status: "ready", topic: "other", draft: "Answer" },
    });
  });

  await t.test("handles a synchronous provider error", async (t) => {
    const post = await startServer(t, () => { throw new Error("Unavailable"); });
    assert.deepEqual(await post('{"text":"Hello"}'), {
      status: 200,
      body: manualReview,
    });
  });
});

test("times out and aborts even when the provider ignores cancellation", async (t) => {
  let modelSignal;
  const post = await startServer(t, (_text, { signal }) => {
    modelSignal = signal;
    return new Promise(() => {});
  });
  const started = performance.now();
  const response = await post('{"text":"Hello"}');
  const elapsed = performance.now() - started;
  assert.deepEqual(response, { status: 200, body: manualReview });
  assert.equal(modelSignal.aborted, true);
  // Allow scheduler/network overhead, but never wait for the mock's 1.2 seconds.
  assert.ok(elapsed >= 250 && elapsed < 1_000, `Response took ${elapsed} ms`);
});

test("does not call the model for invalid input", async (t) => {
  let calls = 0;
  const post = await startServer(t, () => { calls += 1; });
  assert.deepEqual(await post('{"text":"  "}'), {
    status: 400,
    body: { status: "invalid_input" },
  });
  assert.equal(calls, 0);
});
