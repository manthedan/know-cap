import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createAppServer } from "../server/index.js";
import { ALL_LEVELS } from "../server/levels/index.js";
import { LIVE_APP_META, describeLiveApp } from "../public/live-app.js";

async function startServer() {
  const server = createAppServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, port, base: `http://127.0.0.1:${port}` };
}

test("Live Mini-Apps cover all 12 Core Patterns and Freebuild Sandbox with explicit archetypes", () => {
  for (const lvl of ALL_LEVELS) {
    const meta = describeLiveApp(lvl.id);
    assert.ok(LIVE_APP_META[lvl.id], `missing LIVE_APP_META entry for ${lvl.id}`);
    assert.ok(meta.archetype && meta.appName && meta.subtitle && meta.tagline);
  }
});

test("HTTP server serves /live-app.html and /live-app.js, honors X-Sim-Options on /sandbox/*, and broadcasts SSE source:'app' + workspace updates", async () => {
  const { server, port, base } = await startServer();
  try {
    const page = await fetch(`${base}/live-app.html`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes("Know CAP"));
    assert.ok(html.includes("/live-app.js"));

    const jsRes = await fetch(`${base}/live-app.js`);
    assert.equal(jsRes.status, 200);

    // Subscribe to SSE for ws-miniapp
    const events = [];
    const sseReq = http.get(
      { hostname: "127.0.0.1", port, path: "/api/workspace/events?workspaceId=ws-miniapp" },
      (res) => {
        res.setEncoding("utf8");
        res.on("data", (chunk) => events.push(chunk));
      }
    );
    await new Promise((r) => setTimeout(r, 80));

    // Load P07 Distributed Cache starter graph -> broadcasts `event: workspace`
    const loadRes = await fetch(`${base}/api/workspace/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Workspace-Id": "ws-miniapp" },
      body: JSON.stringify({ levelId: "17-distributed-cache-routing", variant: "starter" }),
    });
    assert.equal(loadRes.status, 200);

    // Malformed X-Sim-Options header is cleanly rejected with 400
    const badSim = await fetch(`${base}/sandbox/v1/kv/hotkey_viral`, {
      headers: { "X-Workspace-Id": "ws-miniapp", "X-Sim-Options": "{not-json" },
    });
    assert.equal(badSim.status, 400);

    // Valid X-Sim-Options + X-Live-App triggers a real 10x stampede on starter (singleflight off)
    const stampede = await fetch(`${base}/sandbox/v1/kv/hotkey_viral`, {
      headers: {
        "X-Workspace-Id": "ws-miniapp",
        "X-Live-App": "1",
        "X-Sim-Options": JSON.stringify({ concurrentStampede: 10 }),
      },
    });
    assert.equal(stampede.status, 200);
    const json = await stampede.json();
    assert.equal(json.origin_reads, 10, "X-Sim-Options concurrentStampede must reach the runtime");
    assert.ok(Array.isArray(json._violations) && json._violations.some((v) => v.code === "CACHE_STAMPEDE"));

    await new Promise((r) => setTimeout(r, 80));
    const streamText = events.join("");
    assert.match(streamText, /event: workspace/, "loading a level broadcasts workspace update to popped-out Live Apps");
    assert.match(streamText, /event: traffic\ndata: \{"source":"app","workspaceId":"ws-miniapp"/, "Live App traffic tags source:'app'");

    sseReq.destroy();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
