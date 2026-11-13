import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SettingsService } from "../src/main/settings-service.ts";

async function fixture(run: (root: string, service: SettingsService) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "huzzah-settings-"));
  const service = new SettingsService(
    () => join(root, "config"),
    () => join(root, "desktop-settings.json"),
    { OPENAI_API_KEY: "test-key" },
  );
  try {
    await run(root, service);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("migrates the recent repository into versioned application settings", () => fixture(async (root, service) => {
  await writeFile(
    join(root, "desktop-settings.json"),
    JSON.stringify({ recentRepository: "/tmp/example" }),
    "utf8",
  );

  assert.equal(await service.getRecentRepository(), "/tmp/example");
  const migrated = JSON.parse(await readFile(join(root, "config", "application.json"), "utf8"));
  assert.deepEqual(migrated, { version: 1, recentRepository: "/tmp/example" });

  await service.setRecentRepository("/tmp/next");
  assert.equal(await service.getRecentRepository(), "/tmp/next");

  await service.setRecentRepository(undefined);
  assert.equal(await service.getRecentRepository(), undefined);
}));

test("stores task settings outside and independently for each repository", () => fixture(async (root, service) => {
  const first = join(root, "first");
  const second = join(root, "second");
  await Promise.all([mkdir(first), mkdir(second)]);

  const initial = await service.getState(first);
  // Providers from the developer's own ~/.pi/agent/models.json are machine-specific, so ignore them here.
  const environmentConnections = initial.connections.filter(({ environmentVariable }) => environmentVariable !== "models.json");
  assert.deepEqual(environmentConnections.map(({ provider, environmentVariable }) => ({ provider, environmentVariable })), [
    { provider: "openai", environmentVariable: "OPENAI_API_KEY" },
  ]);
  assert.ok(initial.models.length > 0);
  assert.ok(initial.project);

  const selected = initial.models.at(-1)!;
  const tasks = structuredClone(initial.project!.tasks);
  tasks.reconciliation = { provider: selected.provider, model: selected.id, reasoning: "high" };
  await service.updateProject({
    repositoryPath: first,
    settings: { tasks, retryEnabled: false, compactionEnabled: true },
  });

  const saved = await service.getState(first);
  assert.deepEqual(saved.project?.tasks.reconciliation, tasks.reconciliation);
  assert.equal(saved.project?.retryEnabled, false);
  assert.equal(saved.project?.compactionEnabled, true);

  const session = await service.getAgentSessionSettings("reconciliation", first);
  assert.equal(session.model?.provider, selected.provider);
  assert.equal(session.model?.id, selected.id);
  assert.equal(session.thinkingLevel, "high");
  assert.equal(session.settingsManager?.getRetryEnabled(), false);
  assert.equal(session.settingsManager?.getCompactionEnabled(), true);

  const untouched = await service.getState(second);
  assert.notEqual(untouched.project?.repositoryPath, saved.project?.repositoryPath);
  assert.equal(untouched.project?.retryEnabled, true);

  await assert.rejects(readFile(join(first, ".huzzah", "settings.json")), { code: "ENOENT" });
  const files = await readdir(join(root, "config", "projects"));
  assert.equal(files.length, 1);
}));
