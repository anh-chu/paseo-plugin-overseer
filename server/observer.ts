import { watchesProject } from "../shared/contracts";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
type PaseoApi = PluginHandlerContext["paseo"];
type PaseoAgent = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];
type PaseoWorkspace = Awaited<ReturnType<PaseoApi["workspaces"]["list"]>>["entries"][number];
import type { Settings, Session } from "../shared/contracts";
import { sessionSchema } from "../shared/contracts";
import { batch, checkedAnalysis, genericName, ingest } from "./activity";
import { Luna, executable, run } from "./model";
import { Store } from "./store";
import { createHash } from "node:crypto";
import { sessionKind } from "../shared/brief";

const MAX_PEERS = 12;
const MAX_WATCHED = 50;
const WATCH_WINDOW_MS = 7 * 24 * 3600 * 1000;

export class Observer {
  readonly lifetime = new AbortController();
  readonly watched = new Map<string, () => void>();
  readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly syncing = new Map<string, Promise<void>>();
  readonly cooldown = new Map<string, number>();
  private cleanups: (() => void | Promise<void>)[] = [];
  private workspaces = new Map<string, PaseoWorkspace>();
  private agents = new Map<string, PaseoAgent>();
  private served = new Map<string, number>();
  private batchNumber = 0;
  private pendingWorkspaceNames = new Map<string, string>();
  private workspaceRenameLocks = new Set<string>();
  private workspaceReviews = new Map<string, string>();
  private workspaceReviewBusy = false;
  private initialized: Promise<void> | null = null;
  private worker: Promise<void> | null = null;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  busy: string | null = null;
  error: string | null = null;
  settings: Settings;
  constructor(readonly paseo: PaseoApi, readonly store: Store, readonly luna: Luna, settings: Settings, readonly home: string) { this.settings = settings; this.luna.setModel(settings.codexModel); this.luna.setSelection(settings.providerModel); }

  start() { return this.initialized ??= this.initialize(); }
  private async initialize() {
    await this.store.load();
    for (const session of Object.values(this.store.state.sessions)) {
      session.status = "not watched";
      if (!session.anchors.length) session.anchors = session.recent.filter(row => row.role === "user_message").slice(-9);
    }
    if (this.lifetime.signal.aborted) return;
    const workspacePage = await this.paseo.workspaces.list({ subscribe: {}, page: { limit: 100 } });
    const acceptWorkspace = (workspace: PaseoWorkspace) => this.observeWorkspace(workspace);
    const workspaces = [...workspacePage.entries];
    let workspaceCursor = workspacePage.pageInfo.nextCursor;
    while (workspaceCursor) {
      const next = await this.paseo.workspaces.list({ page: { limit: 100, cursor: workspaceCursor } });
      workspaces.push(...next.entries); workspaceCursor = next.pageInfo.nextCursor;
    }
    workspaces.forEach(acceptWorkspace);
    this.cleanups.push(() => workspacePage.subscription.release());
    workspacePage.subscription.subscribe({
      snapshot: page => page.entries.forEach(acceptWorkspace),
      update: message => {
        if (message.type !== "workspace_update") return;
        const update = message.payload;
        if (update.kind === "upsert") acceptWorkspace(update.workspace);
        else {
          this.workspaces.delete(update.id);
          for (const agent of this.agents.values()) if (agent.workspaceId === update.id) this.forget(agent.id);
        }
      },
    });
    const agents = await this.paseo.agents.list({ subscribe: {}, page: { limit: 100 }, sort: [{key: "updated_at", direction: "desc"}] });
    this.cleanups.push(() => agents.subscription.release());
    agents.subscription.subscribe({
      snapshot: page => { for (const entry of page.entries) this.accept(entry.agent); },
      update: message => {
        if (message.type !== "agent_update") return;
        if (message.payload.kind === "upsert") this.accept(message.payload.agent);
        else this.forget(message.payload.agentId);
      },
    });
    for (const entry of agents.entries) this.accept(entry.agent);
    let cursor = agents.pageInfo.nextCursor;
    while (cursor) {
      const page = await this.paseo.agents.list({ page: { limit: 100, cursor } });
      for (const entry of page.entries) this.accept(entry.agent);
      cursor = page.pageInfo.nextCursor;
    }
    this.kick();
  }

  observeWorkspace(workspace: PaseoWorkspace) {
    const title = workspace.title ?? workspace.name;
    const tracked = this.store.state.workspaceNames[workspace.id];
    if (tracked && tracked.name !== title && this.pendingWorkspaceNames.get(workspace.id) !== title) {
      tracked.locked = true;
      void this.store.save().catch(() => { this.error = "Cannot save workspace name protection"; });
    }
    this.workspaces.set(workspace.id, workspace);
    for (const session of Object.values(this.store.state.sessions)) if (session.workspaceId === workspace.id) session.workspaceTitle = title;
    for (const agent of this.agents.values()) if (agent.workspaceId === workspace.id) this.accept(agent);
  }

  workspaceNameLocked(workspaceId: string, title: string) {
    const tracked = this.store.state.workspaceNames[workspaceId];
    return tracked ? tracked.locked || tracked.name !== title : false;
  }

  async toggleWorkspaceNameLock(id: string) {
    const session = this.store.state.sessions[id];
    if (!session || !this.watched.has(id)) throw new Error("This session is outside the watched projects");
    this.store.state.workspaceNames[session.workspaceId] = {
      name: session.workspaceTitle,
      locked: !this.workspaceNameLocked(session.workspaceId, session.workspaceTitle), renamedAt: 0,
    };
    await this.store.save();
    this.kick();
  }

  async nameReadyWorkspaces() {
    if (!this.settings.enabled || !this.settings.autoNameWorkspaces || this.lifetime.signal.aborted || this.workspaceReviewBusy) return;
    this.workspaceReviewBusy = true;
    try {
    const workspaceIds = new Set(Object.values(this.store.state.sessions).filter(session => this.watched.has(session.id)).map(session => session.workspaceId));
    for (const workspaceId of workspaceIds) {
      if (this.pendingWorkspaceNames.has(workspaceId)) continue;
      const tabs = Object.values(this.store.state.sessions).filter(session => session.workspaceId === workspaceId && this.watched.has(session.id));
      const first = tabs[0];
      if (!first || tabs.some(session => !session.analysis || session.pending.length || session.coverage === "recovering" || this.timers.has(session.id))) continue;
      if (this.workspaceNameLocked(workspaceId, first.workspaceTitle)) continue;
      const tracked = this.store.state.workspaceNames[workspaceId];
      if (tracked && Date.now() - tracked.renamedAt < 30 * 60 * 1000) continue;
      const signature = createHash("sha256").update(JSON.stringify(tabs.map(session => [session.id, session.workspaceTitle, session.analysis!.purpose, session.analysis!.scope, session.analysis!.decisions]))).digest("hex");
      if (this.workspaceReviews.get(workspaceId) === signature) continue;
      try {
        const titleBefore = first.workspaceTitle;
        const name = (await this.luna.nameWorkspace(tabs, this.lifetime.signal)).trim();
        if (name.length < 5 || /[\r\n]/.test(name)) throw new Error("The model returned an invalid workspace name");
        const currentTabs = Object.values(this.store.state.sessions).filter(session => session.workspaceId === workspaceId && this.watched.has(session.id));
        if (this.lifetime.signal.aborted || !this.settings.enabled || !this.settings.autoNameWorkspaces ||
          currentTabs.length !== tabs.length || currentTabs.some(session => !tabs.includes(session)) ||
          first.workspaceTitle !== titleBefore || tabs.some(session => session.pending.length || this.timers.has(session.id) || session.workspaceId !== workspaceId || !this.watched.has(session.id)) || this.workspaceNameLocked(workspaceId, first.workspaceTitle)) continue;
        this.workspaceReviews.set(workspaceId, signature);
        for (const session of tabs) session.analysis!.workspaceName = name;
        if (name !== first.workspaceTitle) await this.rename(first.id, true);
        else await this.store.save();
      }
      catch (error) { this.recordError(first.id, error); }
    }
    } finally { this.workspaceReviewBusy = false; }
  }

  private accept(agent: PaseoAgent) {
    this.agents.set(agent.id, agent);
    const workspace = agent.workspaceId ? this.workspaces.get(agent.workspaceId) : undefined;
    if (!this.settings.enabled || agent.archivedAt || agent.internal || !workspace ||
      !watchesProject(this.settings, workspace.projectId, workspace.projectDisplayName)) {
      this.forget(agent.id); return;
    }
    let session = this.store.state.sessions[agent.id];
    if (!session) this.store.state.sessions[agent.id] = session = sessionSchema.parse({
      id: agent.id, workspaceId: workspace.id, projectId: workspace.projectId,
      projectName: workspace.projectDisplayName, workspaceTitle: workspace.title ?? workspace.name,
      title: agent.title ?? "Untitled session", status: agent.status,
    });
    session.status = agent.status;
    session.kind = sessionKind(agent.title, agent.labels);
    session.workspaceId = workspace.id;
    session.projectId = workspace.projectId;
    session.workspaceTitle = workspace.title ?? workspace.name;
    session.projectName = workspace.projectDisplayName;
    if (session.lastAutoName && agent.title !== session.lastAutoName) session.nameLocked = true;
    session.title = agent.title ?? "Untitled session";
    if (this.watched.has(agent.id) || this.lifetime.signal.aborted) return;
    // Idle sessions older than a week keep their saved state but get no live subscription.
    if (agent.status !== "running" && Date.now() - Date.parse(agent.updatedAt) > WATCH_WINDOW_MS) { this.forget(agent.id); return; }
    this.evictIdle(agent.id);
    const subscription = this.paseo.agents.ref(agent.id).timeline.subscribe(event => {
      if (event.event.type === "error") {
        session.error = "Live observation disconnected; reconnecting";
        this.watched.get(agent.id)?.(); this.watched.delete(agent.id);
        this.schedule(agent.id, 5000, () => { this.accept(this.agents.get(agent.id) ?? agent); });
      } else if (event.event.type === "replacement" || event.event.type === "subscription_restored") {
        session.coverage = "recovering"; this.schedule(agent.id, 100);
      } else if (event.event.type === "timeline" || /turn_(completed|failed|canceled)/.test(event.event.type)) {
        this.schedule(agent.id, 1500);
      }
    });
    this.watched.set(agent.id, subscription);
    void subscription.ready.then(() => this.schedule(agent.id, 100)).catch(() => {
      session.error = "Cannot subscribe to this session";
      this.watched.delete(agent.id);
      this.schedule(agent.id, 10000, () => this.accept(this.agents.get(agent.id) ?? agent));
    });
  }

  // Keep at most MAX_WATCHED subscriptions: drop the least recently updated idle ones first.
  private evictIdle(keep: string) {
    while (this.watched.size >= MAX_WATCHED) {
      const victim = [...this.watched.keys()].filter(id => id !== keep && this.agents.get(id)?.status !== "running")
        .sort((a, b) => Date.parse(this.agents.get(a)?.updatedAt ?? "") - Date.parse(this.agents.get(b)?.updatedAt ?? ""))[0];
      if (!victim) return;
      this.forget(victim);
    }
  }

  private forget(id: string) {
    this.watched.get(id)?.(); this.watched.delete(id);
    const timer = this.timers.get(id); if (timer) clearTimeout(timer);
    this.timers.delete(id);
    if (this.store.state.sessions[id]) this.store.state.sessions[id].status = "not watched";
  }

  private schedule(id: string, delay: number, action = () => { void this.sync(id).catch(error => this.recordError(id, error)); }) {
    if (this.lifetime.signal.aborted || this.timers.has(id)) return;
    this.timers.set(id, setTimeout(() => { this.timers.delete(id); if (!this.lifetime.signal.aborted) action(); }, delay));
  }

  private recordError(id: string, error: unknown) {
    const session = this.store.state.sessions[id];
    if (session) session.error = error instanceof Error ? error.message : "Observation failed";
    void this.store.save().catch(() => { this.error = "Cannot save observation state"; });
  }

  sync(id: string) {
    const current = this.syncing.get(id); if (current) { this.schedule(id, 1000); return current; }
    const promise = this.readDelta(id).finally(() => this.syncing.delete(id));
    this.syncing.set(id, promise); return promise;
  }

  private async readDelta(id: string) {
    const session = this.store.state.sessions[id];
    if (!session || !this.watched.has(id) || !this.settings.enabled) return;
    const timeline = this.paseo.agents.ref(id).timeline;
    let page = await timeline.refetch({ direction: session.epoch ? "after" : "tail", limit: 50, projection: "canonical",
      ...(session.epoch ? { cursor: { epoch: session.epoch, seq: Math.max(0, session.cursor - 1) } } : {}),
    });
    if (page.error) throw new Error("Cannot read session activity");
    if (!session.epoch || page.staleCursor || page.reset || page.epoch !== session.epoch) {
      page = await timeline.refetch({ direction: "tail", limit: 50, projection: "canonical" });
      if (page.error) throw new Error("Cannot establish session history");
      const reset = session.epoch !== null;
      if (reset) { session.pending = []; session.recent = []; session.anchors = []; session.fingerprints = {}; session.cursor = 0; session.lastActivityAt = null; }
      session.epoch = page.epoch;
      session.coverage = page.hasOlder || page.gap || reset ? "partial" : "following";
      session.historyIncomplete = session.coverage === "partial";
      if (page.hasOlder) {
        const head = await timeline.refetch({ direction: "before", cursor: { epoch: page.epoch, seq: page.window.minSeq + 30 }, limit: 30, projection: "canonical" });
        if (!head.error && !head.staleCursor && head.epoch === page.epoch) ingest(session, head.entries);
      }
    }
    if (page.gap) { session.coverage = "partial"; session.historyIncomplete = true; }
    let pages = 0;
    let needsRecovery = false;
    while (!this.lifetime.signal.aborted) {
      if (page.staleCursor || page.epoch !== session.epoch) { session.coverage = "recovering"; needsRecovery = true; this.schedule(id, 500); break; }
      if (page.gap) { session.coverage = "partial"; session.historyIncomplete = true; }
      ingest(session, page.entries);
      await this.store.save();
      if (!page.hasNewer || !page.endCursor) break;
      if (++pages >= 20) { this.schedule(id, 1000); break; }
      page = await timeline.refetch({ direction: "after", cursor: page.endCursor, limit: 50, projection: "canonical" });
      if (page.error) throw new Error("Activity recovery interrupted; saved position retained");
    }
    if (session.coverage === "recovering" && !needsRecovery) session.coverage = session.historyIncomplete ? "partial" : "following";
    session.error = null;
    this.kick();
  }

  private kick() {
    if (this.worker || !this.settings.enabled || this.lifetime.signal.aborted) return;
    this.worker = this.drain().catch(error => { this.error = error instanceof Error ? error.message : "Observer failed"; })
      .finally(() => {
        this.worker = null;
        if (!this.lifetime.signal.aborted && !this.wakeTimer) this.wakeTimer = setTimeout(() => { this.wakeTimer = null; this.kick(); }, 5000);
      });
  }

  private async drain() {
    while (!this.lifetime.signal.aborted && this.settings.enabled) {
      const session = Object.values(this.store.state.sessions)
        .filter(value => this.watched.has(value.id) && value.pending.length && (this.cooldown.get(value.id) ?? 0) <= Date.now())
        .sort((a,b) => (this.served.get(a.id) ?? 0) - (this.served.get(b.id) ?? 0) || Number(b.status === "running") - Number(a.status === "running"))[0];
      if (!session) { await this.nameReadyWorkspaces(); return; }
      const inputs = batch(session.pending);
      const epoch = session.epoch;
      const projectId = session.projectId;
      const workspaceId = session.workspaceId;
      const peers = Object.values(this.store.state.sessions).filter(peer => peer.id !== session.id && peer.projectId === session.projectId && this.watched.has(peer.id))
        .sort((a, b) => Number(b.workspaceId === workspaceId) - Number(a.workspaceId === workspaceId) || (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "")).slice(0, MAX_PEERS);
      this.busy = session.id;
      this.served.set(session.id, ++this.batchNumber);
      try {
        const result = await this.luna.analyze(session, peers, inputs, this.lifetime.signal);
        if (this.lifetime.signal.aborted || !this.settings.enabled || epoch !== session.epoch || projectId !== session.projectId || workspaceId !== session.workspaceId || !this.watched.has(session.id)) continue;
        session.analysis = checkedAnalysis(result, session, peers, inputs);
        const processed = new Set(inputs.map(input => `${input.seq}:${input.fingerprint}`));
        session.pending = session.pending.filter(input => !processed.has(`${input.seq}:${input.fingerprint}`));
        session.updatedAt = new Date().toISOString(); session.error = null;
        await this.store.save();
        if (this.settings.autoName && !session.nameLocked && (genericName(session.title) || session.title === session.lastAutoName)) await this.rename(session.id, false);
        await this.nameReadyWorkspaces();
      } catch (error) {
        this.recordError(session.id, error);
        this.cooldown.set(session.id, Date.now() + 60000);
      } finally { this.busy = null; }
    }
  }

  async review(id: string) {
    await this.sync(id);
    const session = this.store.state.sessions[id];
    if (!session || !this.watched.has(id)) throw new Error("This session is outside the watched projects");
    if (!session.pending.length) session.pending = [...session.recent];
    this.served.set(id, -1);
    this.cooldown.delete(id); await this.store.save(); this.kick();
  }

  async rename(id: string, workspace: boolean) {
    const session = this.store.state.sessions[id];
    if (!session?.analysis || !this.watched.has(id)) throw new Error("Review this session before naming it");
    if (workspace) {
      if (this.workspaceRenameLocks.has(session.workspaceId)) throw new Error("This workspace is already being named");
      this.workspaceRenameLocks.add(session.workspaceId);
      try {
      const current = await this.paseo.workspaces.ref(session.workspaceId).refresh();
      if (!current || (current.title ?? current.name) !== session.workspaceTitle) throw new Error("Workspace name changed; refresh before applying this name");
      const title = session.analysis.workspaceName;
      this.pendingWorkspaceNames.set(session.workspaceId, title);
      try {
        await this.paseo.workspaces.ref(session.workspaceId).setTitle(title);
        for (const other of Object.values(this.store.state.sessions)) if (other.workspaceId === session.workspaceId) other.workspaceTitle = title;
        this.store.state.workspaceNames[session.workspaceId] = { name: title, locked: false, renamedAt: Date.now() };
      } finally { this.pendingWorkspaceNames.delete(session.workspaceId); }
      } finally { this.workspaceRenameLocks.delete(session.workspaceId); }
    } else {
      const current = await this.paseo.agents.ref(id).refresh();
      if (!current || current.agent.title !== session.title) throw new Error("Session name changed; refresh before applying this name");
      const name = session.analysis.suggestedName;
      await run(await executable("paseo"), ["agent", "update", id, "--name", name, "--home", this.home, "--json"], "", this.luna.directory, this.lifetime.signal, 10000);
      session.title = name; session.lastAutoName = name;
    }
    await this.store.save();
  }

  async updateSettings(settings: Settings) {
    this.settings = settings; this.luna.setModel(settings.codexModel); this.luna.setSelection(settings.providerModel);
    let cursor: string | undefined;
    do {
      const page = await this.paseo.agents.list({ page: { limit: 100, ...(cursor ? {cursor} : {}) } });
      for (const entry of page.entries) this.accept(entry.agent);
      cursor = page.pageInfo.nextCursor ?? undefined;
    } while (cursor);
    this.kick();
  }

  async stop() {
    this.lifetime.abort();
    for (const timer of this.timers.values()) clearTimeout(timer);
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    for (const unsubscribe of this.watched.values()) unsubscribe();
    this.watched.clear();
    for (const cleanup of this.cleanups.reverse()) await cleanup();
    await Promise.allSettled([...this.syncing.values(), ...(this.worker ? [this.worker] : [])]);
    await this.store.flush();
  }
}
