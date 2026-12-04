import { describe, expect, it } from "vitest";

import type { HaiAgentsClient } from "../src/client/Client.js";
import type { SessionChanges, TrajectoryStatus } from "../src/client/api/index.js";
import { attachToolDefinitions, SessionHandle, waitForSession } from "../src/client/polling.js";
import { asTools, tool, toolDefinition } from "../src/client/tools.js";

const add = tool({
  name: "add",
  description: "Add two numbers.",
  inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } },
  fn: ({ a, b }) => (a as number) + (b as number),
});

const boom = tool({
  name: "boom",
  description: "Always fails.",
  inputSchema: { type: "object", properties: {} },
  fn: () => {
    throw new Error("kaput");
  },
});

function awaitingEvent(calls: { id?: string; tool_name: string; args?: Record<string, unknown> }[]) {
  return {
    type: "ActiveStateChangeEvent",
    // Events arrive through the serde layer, so the data is camelCase at runtime.
    data: {
      state: "awaiting_tool_results",
      pendingToolCalls: calls.map((c) => ({ id: c.id, toolName: c.tool_name, args: c.args })),
    },
    timestamp: new Date(),
  };
}

type Step = { changes?: Partial<SessionChanges>; status: TrajectoryStatus | "awaiting_tool_results" };

function fakeClient(steps: Step[], postStatus = 200) {
  const posts: unknown[] = [];
  let changesIdx = 0;
  let statusIdx = 0;
  const client = {
    sessions: {
      getSessionChanges: async () => {
        const step = steps[Math.min(changesIdx++, steps.length - 1)];
        return { status: step.status, newEvents: [], answer: null, ...step.changes } as unknown as SessionChanges;
      },
      getSessionStatus: async () => ({ status: steps[Math.min(statusIdx++, steps.length - 1)].status }),
    },
    fetch: async (_input: unknown, init?: { body?: string }) => {
      posts.push(JSON.parse(init?.body ?? "null"));
      return new Response("", { status: postStatus });
    },
  } as unknown as HaiAgentsClient;
  return { client, posts };
}

describe("attachToolDefinitions", () => {
  it("uses the override for referenced agents and the agent itself for inline ones", () => {
    const referenced = attachToolDefinitions({ agent: "h/web-surfer-pro" }, [add]);
    expect(referenced.agent).toBe("h/web-surfer-pro");
    expect(referenced.overrides).toEqual({
      "agent.tools": [{ name: add.name, description: add.description, input_schema: add.inputSchema }],
    });
    const inline = attachToolDefinitions({ agent: { name: "a", environments: [] } as never }, [add]);
    expect(inline.agent).toEqual({
      name: "a",
      environments: [],
      tools: [{ name: add.name, description: add.description, inputSchema: add.inputSchema }],
    });
    expect(inline.overrides).toBeUndefined();
  });
});

describe("asTools", () => {
  it("rejects duplicate names", () => {
    expect(() => asTools([add, add])).toThrow(/Duplicate tool names: add/);
  });
});

describe("waitForSession tool dispatch", () => {
  it("executes pending calls exactly once and posts a batch", async () => {
    const pending = [
      { id: "c1", tool_name: "add", args: { a: 2, b: 3 } },
      { id: "c2", tool_name: "boom" },
      { id: "c3", tool_name: "ghost" },
    ];
    const { client, posts } = fakeClient([
      { status: "awaiting_tool_results", changes: { newEvents: [awaitingEvent(pending)] } },
      { status: "awaiting_tool_results", changes: { newEvents: [awaitingEvent(pending)] } },
      { status: "completed", changes: { answer: "done" } },
    ]);

    const result = await waitForSession(client, { id: "s1", tools: [add, boom], waitForSeconds: 0 });

    expect(result.status).toBe("completed");
    expect(posts).toHaveLength(1);
    const body = posts[0] as { type: string; results: unknown[] };
    expect(body.type).toBe("batch");
    expect(body.results).toEqual([
      { kind: "tool_result", tool_req: { tool_name: "add", args: { a: 2, b: 3 }, id: "c1" }, result: 5 },
      { kind: "error_event", error: "Error: kaput", origin: "client", tool_req: { tool_name: "boom", args: {}, id: "c2" } },
      {
        kind: "error_event",
        error: 'Tool "ghost" is not registered with this client.',
        origin: "client",
        tool_req: { tool_name: "ghost", args: {}, id: "c3" },
      },
    ]);
  });

  it("posts a single result without batch wrapping", async () => {
    const { client, posts } = fakeClient([
      { status: "awaiting_tool_results", changes: { newEvents: [awaitingEvent([{ id: "c1", tool_name: "add", args: { a: 1, b: 1 } }])] } },
      { status: "completed" },
    ]);

    await waitForSession(client, { id: "s1", tools: [add], waitForSeconds: 0 });

    expect(posts).toEqual([{ kind: "tool_result", tool_req: { tool_name: "add", args: { a: 1, b: 1 }, id: "c1" }, result: 2 }]);
  });

  it("tolerates 409 from tool_results when the session already finished", async () => {
    const { client } = fakeClient(
      [
        { status: "awaiting_tool_results", changes: { newEvents: [awaitingEvent([{ id: "c1", tool_name: "add", args: { a: 1, b: 1 } }])] } },
        { status: "completed" },
      ],
      409,
    );

    const result = await waitForSession(client, { id: "s1", tools: [add], waitForSeconds: 0 });
    expect(result.status).toBe("completed");
  });

  it("stops on awaiting_tool_results when no tools were given", async () => {
    const { client, posts } = fakeClient([
      { status: "awaiting_tool_results", changes: { newEvents: [awaitingEvent([{ id: "c1", tool_name: "add" }])] } },
      { status: "completed" },
    ]);

    const result = await waitForSession(client, { id: "s1", waitForSeconds: 0 });

    expect(result.status).toBe("awaiting_tool_results");
    expect(posts).toEqual([]);
  });

  it("throws on a non-409 post failure", async () => {
    const { client } = fakeClient(
      [
        { status: "awaiting_tool_results", changes: { newEvents: [awaitingEvent([{ id: "c1", tool_name: "add", args: { a: 1, b: 1 } }])] } },
        { status: "completed" },
      ],
      500,
    );

    await expect(waitForSession(client, { id: "s1", tools: [add], waitForSeconds: 0 })).rejects.toThrow(/HTTP 500/);
  });

  it("executes only the latest advertised pending list", async () => {
    const stale = awaitingEvent([
      { id: "c1", tool_name: "add", args: { a: 1, b: 1 } },
      { id: "c2", tool_name: "add", args: { a: 2, b: 2 } },
    ]);
    const refreshed = awaitingEvent([{ id: "c2", tool_name: "add", args: { a: 2, b: 2 } }]);
    const { client, posts } = fakeClient([
      { status: "awaiting_tool_results", changes: { newEvents: [stale, refreshed] } },
      { status: "completed" },
    ]);

    await waitForSession(client, { id: "s1", tools: [add], waitForSeconds: 0 });

    expect(posts).toEqual([{ kind: "tool_result", tool_req: { tool_name: "add", args: { a: 2, b: 2 }, id: "c2" }, result: 4 }]);
  });

  it("recovers pending calls when joining past the advertising event", async () => {
    const pending = [{ id: "c1", tool_name: "add", args: { a: 1, b: 1 } }];
    const statuses = ["awaiting_tool_results", "completed"];
    let statusIdx = 0;
    const posts: unknown[] = [];
    const client = {
      sessions: {
        getSessionChanges: async ({ fromIndex }: { fromIndex?: number }) =>
          fromIndex === 0
            ? ({ newEvents: [awaitingEvent(pending)], answer: "done" } as unknown as SessionChanges)
            : null,
        getSessionStatus: async () => ({ status: statuses[Math.min(statusIdx++, statuses.length - 1)] }),
      },
      fetch: async (_input: unknown, init?: { body?: string }) => {
        posts.push(JSON.parse(init?.body ?? "null"));
        return new Response("", { status: 200 });
      },
    } as unknown as HaiAgentsClient;

    const result = await waitForSession(client, { id: "s1", fromIndex: 9, tools: [add], waitForSeconds: 0 });

    expect(result.status).toBe("completed");
    expect(posts).toHaveLength(1);
    expect((posts[0] as { tool_req: { id: string } }).tool_req.id).toBe("c1");
  });

  it("does not dispatch when the live status left awaiting_tool_results", async () => {
    const { client, posts } = fakeClient([
      { status: "running", changes: { newEvents: [awaitingEvent([{ id: "c1", tool_name: "add", args: { a: 1, b: 1 } }])] } },
      { status: "completed" },
    ]);

    await waitForSession(client, { id: "s1", tools: [add], waitForSeconds: 0 });

    expect(posts).toEqual([]);
  });

  it("rejects tools with includeEvents=false", async () => {
    const { client } = fakeClient([{ status: "completed" }]);
    await expect(waitForSession(client, { id: "s1", tools: [add], includeEvents: false })).rejects.toThrow(
      /includeEvents/,
    );
  });
});

describe("SessionHandle result retry", () => {
  it("re-posts a result after a failed post instead of running the tool again", async () => {
    let runs = 0;
    const write = tool({
      name: "write",
      description: "Record one write.",
      inputSchema: { type: "object", properties: {} },
      fn: () => ++runs,
    });
    const awaiting = { status: "awaiting_tool_results" as const, changes: { newEvents: [awaitingEvent([{ id: "c1", tool_name: "write" }])] } };
    const posts: unknown[] = [];
    const statuses = ["awaiting_tool_results", "awaiting_tool_results", "completed"];
    let served = false;
    const client = {
      sessions: {
        // Each status read ends a poll; the awaiting events are served once per poll.
        getSessionChanges: async () => {
          const events = served ? [] : awaiting.changes.newEvents;
          served = true;
          return { newEvents: events, answer: null } as unknown as SessionChanges;
        },
        getSessionStatus: async () => {
          served = false;
          return { status: statuses.shift() ?? "completed" };
        },
      },
      fetch: async (_input: unknown, init?: { body?: string }) => {
        posts.push(JSON.parse(init?.body ?? "null"));
        // The first post fails; the next one lands.
        return new Response("", { status: posts.length === 1 ? 503 : 200 });
      },
    } as unknown as HaiAgentsClient;
    const handle = new SessionHandle(client, "s1", undefined, [write]);

    await expect(handle.waitForCompletion({ waitForSeconds: 0 })).rejects.toThrow(/HTTP 503/);
    await handle.waitForCompletion({ waitForSeconds: 0 });

    expect(runs).toBe(1);
    expect(posts).toHaveLength(2);
    expect(posts[1]).toEqual(posts[0]);
  });
});
