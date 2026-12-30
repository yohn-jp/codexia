import path from 'node:path';
import {
  type ActionDescriptor,
  type ActionResult,
  type CapabilityDefinition,
  type ChangeOperation,
  type ChangeProposal,
  type HttpContribution,
  isModuleIdentifier,
  type JobOutcome,
  type JobRequest,
  type LocalInference,
  type MachineError,
  type McpEventHost,
  MODULE_EFFECTS,
  type ModuleAction,
  type ModuleActionContext,
  type ModuleAvailability,
  type ModuleChangeSetProposal,
  type ModuleContext,
  type ModuleDefinition,
  type ModuleId,
  type ModuleManifest,
  type ModuleStatus,
  type NativeChangeSetReference,
  type OwnModuleRecord,
  type OwnModuleRecordProposal,
  type RegisteredModuleChangeSet,
  type SnapshotId,
  type SpeakerStatePort,
  snapshotKey,
  UI_CONTRIBUTION_CATEGORIES,
  UI_CONTRIBUTION_CONTEXTS,
  UI_CONTRIBUTION_KINDS,
  type WorkerService,
} from '@codexia/contracts';
import { type CapabilityLease, type CapabilityProvider, SharedCapabilityPool } from './capability-pool.js';
import { isValidHttpContributionDescriptor } from './http-descriptor.js';
import { type ResolvedModulePlan, resolveModulePlan } from './module-plan.js';
import { isModuleId, MODULE_IDS, ModuleRuntimeError } from './runtime-error.js';
import { type WorkerJobLifecycleListener, WorkerSupervisor, type WorkerSupervisorOptions } from './worker-supervisor.js';

export type ModuleLoader = (context: ModuleContext) => Promise<ModuleDefinition>;
export type DomainJobProgressSink = (progress: number) => Promise<void>;
export type DomainJobActionExecutor = (reportProgress?: DomainJobProgressSink) => Promise<ActionResult>;

const UI_CONTRIBUTION_FIELDS = new Set([
  'contractVersion',
  'kind',
  'contexts',
  'multipleInstances',
  'id',
  'module',
  'title',
  'category',
  'summary',
  'action',
]);

export interface ModuleRuntimeOptions {
  manifests: readonly ModuleManifest[];
  enabled: readonly string[];
  /** Imported only after an included module is enabled and explicitly activated. */
  loaders?: Readonly<Partial<Record<ModuleId, ModuleLoader>>>;
  hostCapabilities?: readonly string[];
  capabilityProviders?: Readonly<Record<string, CapabilityProvider>>;
  cacheDirectory: string;
  speakerState?: SpeakerStatePort;
  mcpEvents?: McpEventHost;
  /** Absolute installed worker paths generated from the trusted profile package. */
  workerEntries?: Readonly<Partial<Record<ModuleId, string>>>;
  /** Base directory for manifest-relative worker entry paths. */
  moduleDirectories?: Readonly<Partial<Record<ModuleId, string>>>;
  workerOptions?: WorkerSupervisorOptions;
  /** Maximum wait for aborted in-process module calls and activation to drain. */
  moduleDrainTimeoutMs?: number;
}

interface OwnModuleRecordScope {
  readonly moduleId: ModuleId;
  readonly snapshot: Readonly<SnapshotId>;
  readonly access: 'owner' | 'public';
  readonly caller?: 'author' | 'external-agent';
  readonly effect: ModuleAction['effect'];
}

const mcpPromptPreview = Symbol('mcpPromptPreview');

export interface ActionHostContext {
  projectId: string;
  reader: ModuleActionContext['reader'];
  signal: AbortSignal;
  /** Core actions are explicitly supplied by the host and run against this same project and reader. */
  actions?: readonly { module: ModuleId | 'core'; action: ModuleAction }[];
  /** Resolves only repositories registered to the same owner; runtime verifies the returned identity. */
  linkedReader?(projectId: string): Promise<ModuleActionContext['reader']>;
  /** Authentication level of the current HTTP caller. Omission grants no owner access. */
  access?: 'owner' | 'public';
  /** Host-derived principal class; MCP transport is external even when it carries an owner session. */
  caller?: 'author' | 'external-agent';
  /** Optional host capability ceiling for nested action discovery and invocation. */
  allowedEffects?: readonly ActionDescriptor['effect'][];
  /** Set by the host for an admitted MCP client; see ModuleActionContext.eventPrincipal. */
  eventPrincipal?: ModuleActionContext['eventPrincipal'];
  authorizeResult?: ModuleActionContext['authorizeResult'];
  projectSelectionRequired?: boolean;
  mcpDelegations?: ModuleActionContext['mcpDelegations'];
  /** Host policies receive the executing module and the snapshot already admitted by the API. */
  findProposal?(proposalId: string): Promise<ChangeProposal | undefined>;
  findChangeSet?(moduleId: ModuleId, proposalId: string): Promise<RegisteredModuleChangeSet | undefined>;
  proposeChangeSet?(moduleId: ModuleId, input: ModuleChangeSetProposal, signal: AbortSignal): Promise<NativeChangeSetReference>;
  readOwnModuleRecord?(scope: OwnModuleRecordScope, key: string, signal: AbortSignal): Promise<OwnModuleRecord | undefined>;
  proposeOwnModuleRecord?(
    scope: OwnModuleRecordScope,
    input: OwnModuleRecordProposal,
    signal: AbortSignal,
  ): Promise<NativeChangeSetReference>;
  /** Host-owned durable tracking around a declared module action. `execute` is safe to call once. */
  trackDomainJob?(
    descriptor: ActionDescriptor & { job: NonNullable<ActionDescriptor['job']> },
    snapshot: SnapshotId,
    signal: AbortSignal,
    execute: DomainJobActionExecutor,
  ): Promise<ActionResult>;
  propose(
    operations: ChangeOperation[],
    evidence?: Parameters<ModuleActionContext['propose']>[1],
    proposalId?: Parameters<ModuleActionContext['propose']>[2],
    signal?: Parameters<ModuleActionContext['propose']>[3],
  ): Promise<ChangeProposal>;
}

export type HttpContributionDescriptor = Omit<HttpContribution, 'handle'>;

export interface ModuleActionRegistration {
  id: string;
  effect: ModuleAction['effect'];
}

interface ModuleSession {
  id: ModuleId;
  controller: AbortController;
  loaderPromise?: Promise<ModuleDefinition>;
  definition?: ModuleDefinition;
  context?: ModuleContext;
  leases: Set<() => Promise<void>>;
  capabilityLeases: Map<string, number>;
  pendingCapabilityIds: Map<string, number>;
  workerServices: Set<WorkerService>;
  calls: number;
  pendingCapabilities: number;
  capabilityDrain?: Promise<void>;
  finishCapabilityDrain?: () => void;
  drain?: Promise<void>;
  finishDrain?: () => void;
  deactivating?: Promise<void>;
}

function machineError(code: string, message: string, retryable = false): MachineError {
  return { code, message: message.slice(0, 512), retryable };
}

function toMachineError(error: unknown): MachineError {
  if (error instanceof ModuleRuntimeError) return machineError(error.code, error.message, error.retryable);
  if (error && typeof error === 'object') {
    const candidate = error as { code?: unknown; message?: unknown; retryable?: unknown };
    if (typeof candidate.code === 'string' && typeof candidate.message === 'string') {
      return machineError(candidate.code, candidate.message, candidate.retryable === true);
    }
  }
  return machineError('module_action_failed', error instanceof Error ? error.message : 'Module action failed');
}

function sameManifest(left: ModuleManifest, right: ModuleManifest): boolean {
  const key = (manifest: ModuleManifest) =>
    JSON.stringify({
      id: manifest.id,
      version: manifest.version,
      contractVersion: manifest.contractVersion,
      dependencies: [...manifest.dependencies].sort(),
      provides: [...manifest.provides].sort(),
      requires: [...manifest.requires].sort(),
      optionalRequires: [...(manifest.optionalRequires ?? [])].sort(),
      serverEntry: manifest.serverEntry ?? null,
      browserEntry: manifest.browserEntry ?? null,
      workerEntry: manifest.workerEntry ?? null,
      statePaths: [...manifest.statePaths].sort(),
      locality: manifest.locality,
    });
  return key(left) === key(right);
}

function actionIdFor(module: ModuleId | 'core', action: ModuleAction): string {
  return action.id.startsWith(`${module}.`) ? action.id : `${module}.${action.id}`;
}

function httpFailure(status: number, code: string, message: string): Response {
  return Response.json({ error: machineError(code, message) }, { status });
}

function sameSnapshot(left: SnapshotId, right: SnapshotId): boolean {
  try {
    return snapshotKey(left) === snapshotKey(right);
  } catch {
    return false;
  }
}

function actionFailure(snapshot: SnapshotId, error: MachineError): ActionResult {
  return { ok: false, snapshot, error };
}

function invalidAction(action: ModuleAction): void {
  if (
    !action ||
    typeof action !== 'object' ||
    typeof action.id !== 'string' ||
    !isModuleIdentifier(action.id) ||
    !(MODULE_EFFECTS as readonly string[]).includes(action.effect) ||
    typeof action.inputSchema?.parse !== 'function' ||
    typeof action.outputSchema?.parse !== 'function' ||
    typeof action.invoke !== 'function'
  ) {
    throw new ModuleRuntimeError('invalid_module_definition', 'Module declares an invalid action');
  }
  copyActionJobDescriptor(action);
}

function copyActionJobDescriptor(action: ModuleAction): ModuleAction['job'] {
  if (action.job === undefined) return undefined;
  const job = action.job as unknown;
  const typeProperty = job && typeof job === 'object' && !Array.isArray(job) ? Object.getOwnPropertyDescriptor(job, 'type') : undefined;
  if (
    action.effect === 'read' ||
    !typeProperty ||
    !('value' in typeProperty) ||
    typeof typeProperty.value !== 'string' ||
    !/^[a-z][a-z0-9-]{0,63}$/.test(typeProperty.value)
  ) {
    throw new ModuleRuntimeError('invalid_module_definition', 'Module declares an invalid domain job action');
  }
  // Treat ModuleAction as package-owned input: copy only the contract field and
  // never expose any undeclared properties attached by the module.
  return { type: typeProperty.value };
}

function validateDefinition(expected: ModuleManifest, definition: ModuleDefinition): void {
  if (
    !definition ||
    typeof definition !== 'object' ||
    !definition.manifest ||
    !sameManifest(expected, definition.manifest) ||
    !Array.isArray(definition.actions) ||
    !Array.isArray(definition.ui) ||
    (definition.http !== undefined && !Array.isArray(definition.http)) ||
    (definition.capabilities !== undefined && !Array.isArray(definition.capabilities)) ||
    typeof definition.dispose !== 'function'
  ) {
    throw new ModuleRuntimeError(
      'module_version_mismatch',
      `Loaded module ${expected.id} does not match installed manifest version ${expected.version}`,
    );
  }
  const declaredCapabilities = new Set(expected.provides);
  const providedCapabilities = new Set<string>();
  for (const capability of definition.capabilities ?? []) {
    if (
      !capability ||
      typeof capability.id !== 'string' ||
      !declaredCapabilities.has(capability.id) ||
      typeof capability.version !== 'string' ||
      !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(capability.version) ||
      typeof capability.create !== 'function' ||
      (capability.dispose !== undefined && typeof capability.dispose !== 'function') ||
      providedCapabilities.has(capability.id)
    ) {
      throw new ModuleRuntimeError('invalid_module_definition', `Module ${expected.id} declares an invalid capability provider`);
    }
    providedCapabilities.add(capability.id);
  }
  if (providedCapabilities.size !== declaredCapabilities.size) {
    throw new ModuleRuntimeError('invalid_module_definition', `Module ${expected.id} did not register every capability in its manifest`);
  }
  const actionIds = new Set<string>();
  const actionNames = new Set<string>();
  for (const action of definition.actions) {
    invalidAction(action);
    if (actionIds.has(action.id))
      throw new ModuleRuntimeError('invalid_module_definition', `Module ${expected.id} declares duplicate action ${action.id}`);
    if (
      /^(?:core|story|diagnostics|nlp|semantic|speaker|assistant|publishing|mcp|search)\./.test(action.id) &&
      !action.id.startsWith(`${expected.id}.`)
    ) {
      throw new ModuleRuntimeError('invalid_module_definition', `Action ${action.id} is not namespaced to ${expected.id}`);
    }
    actionIds.add(action.id);
    const canonical = actionIdFor(expected.id, action);
    if (actionNames.has(canonical))
      throw new ModuleRuntimeError('invalid_module_definition', `Module ${expected.id} declares duplicate action ${canonical}`);
    actionNames.add(canonical);
  }
  const contributionIds = new Set<string>();
  for (const contribution of definition.ui) {
    if (
      !contribution ||
      contribution.module !== expected.id ||
      !isModuleIdentifier(contribution.id) ||
      Object.keys(contribution).some(key => !UI_CONTRIBUTION_FIELDS.has(key)) ||
      contribution.contractVersion !== 1 ||
      !(UI_CONTRIBUTION_KINDS as readonly string[]).includes(contribution.kind) ||
      !Array.isArray(contribution.contexts) ||
      contribution.contexts.length === 0 ||
      contribution.contexts.length > 3 ||
      new Set(contribution.contexts).size !== contribution.contexts.length ||
      contribution.contexts.some(context => !(UI_CONTRIBUTION_CONTEXTS as readonly string[]).includes(context)) ||
      typeof contribution.multipleInstances !== 'boolean' ||
      typeof contribution.title !== 'string' ||
      contribution.title.length > 256 ||
      !(UI_CONTRIBUTION_CATEGORIES as readonly string[]).includes(contribution.category) ||
      typeof contribution.summary !== 'string' ||
      contribution.summary.length > 256 ||
      (!actionIds.has(contribution.action) && !actionNames.has(actionIdFor(expected.id, { id: contribution.action } as ModuleAction))) ||
      contributionIds.has(contribution.id)
    ) {
      throw new ModuleRuntimeError('invalid_module_definition', `Module ${expected.id} declares an invalid UI contribution`);
    }
    contributionIds.add(contribution.id);
  }
  const httpIds = new Set<string>();
  const httpPaths = new Map<string, Set<string>>();
  for (const contribution of definition.http ?? []) {
    const methods = contribution?.methods;
    if (!isValidHttpContributionDescriptor(contribution) || typeof contribution.handle !== 'function' || httpIds.has(contribution.id)) {
      throw new ModuleRuntimeError('invalid_module_definition', `Module ${expected.id} declares an invalid HTTP contribution`);
    }
    const routeMethods = httpPaths.get(contribution.path) ?? new Set<string>();
    if (methods.some(method => routeMethods.has(method))) {
      throw new ModuleRuntimeError('invalid_module_definition', `Module ${expected.id} declares duplicate HTTP method/path pairs`);
    }
    for (const method of methods) routeMethods.add(method);
    httpPaths.set(contribution.path, routeMethods);
    httpIds.add(contribution.id);
  }
  const declaredHttp = (expected.http ?? [])
    .map(({ id, path, methods, access, effect }) => ({ id, path, methods: [...methods], access, effect }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const implementedHttp = (definition.http ?? [])
    .map(({ id, path, methods, access, effect }) => ({ id, path, methods: [...methods], access, effect }))
    .sort((a, b) => a.id.localeCompare(b.id));
  if (JSON.stringify(declaredHttp) !== JSON.stringify(implementedHttp)) {
    throw new ModuleRuntimeError('invalid_module_definition', `Module ${expected.id} HTTP contributions do not match its manifest`);
  }
}

/**
 * A proposal result quotes stored content (proposal writes, merged entities, formatted text).
 * An external client without the read effect receives only the proposal identities.
 */
export function discloseResult(
  result: ActionResult,
  effect: ModuleAction['effect'],
  host: Pick<ActionHostContext, 'allowedEffects'>,
): ActionResult {
  if (!result.ok || effect !== 'propose' || !host.allowedEffects || host.allowedEffects.includes('read')) return result;
  // Core's native ChangeSet proposals carry their identity in the data instead of `proposals`.
  const native = result.data as { changeSet?: { id?: unknown }; replayed?: unknown } | null;
  const changeSetId = native?.changeSet?.id;
  // A replay registers nothing anew, so its action names the registered proposal in the data.
  const registered = (result.data as { proposalId?: unknown } | null)?.proposalId;
  return {
    ok: true,
    snapshot: result.snapshot,
    data: {
      proposalIds: result.proposals?.map(proposal => proposal.id) ?? (typeof registered === 'string' ? [registered] : []),
      ...(result.changeSets ? { changeSetIds: result.changeSets.map(reference => reference.id) } : {}),
      ...(typeof changeSetId === 'string' ? { changeSetId, replayed: native?.replayed === true } : {}),
    },
  };
}

/** Attach what an action registered for author review to its successful result. */
function withRegistrations(result: ActionResult, proposals: ChangeProposal[], changeSets: NativeChangeSetReference[]): ActionResult {
  if (!result.ok) return result;
  return { ...result, ...(proposals.length ? { proposals } : {}), ...(changeSets.length ? { changeSets } : {}) };
}

/** Marks a composition made by a proposing action, which may read what it needs to register the proposal. */
const composedByProposal = Symbol('codexia.composed-by-proposal');
type ComposedHost = ActionHostContext & { [composedByProposal]?: true };

function effectAdmitted(host: ComposedHost, effect: ModuleAction['effect']): boolean {
  if (!host.allowedEffects || host.allowedEffects.includes(effect)) return true;
  return effect === 'read' && host[composedByProposal] === true;
}

/** Metadata-first lifecycle host for trusted installed modules. */
export class ModuleRuntime {
  private readonly manifests: ReadonlyMap<ModuleId, Readonly<ModuleManifest>>;
  private readonly loaders: Readonly<Partial<Record<ModuleId, ModuleLoader>>>;
  private readonly workerEntries: Readonly<Partial<Record<ModuleId, string>>>;
  private readonly moduleDirectories: Readonly<Partial<Record<ModuleId, string>>>;
  private readonly cacheDirectory: string;
  private readonly speakerState: SpeakerStatePort | undefined;
  private readonly mcpEvents: McpEventHost | undefined;
  private readonly hostCapabilities: readonly string[];
  private readonly capabilityPool: SharedCapabilityPool;
  private readonly workers: WorkerSupervisor;
  private readonly moduleDrainTimeoutMs: number;
  private readonly sessions = new Map<ModuleId, ModuleSession>();
  private requested = new Set<ModuleId>();
  private plan: ResolvedModulePlan;
  private shuttingDown = false;

  constructor(options: ModuleRuntimeOptions) {
    this.loaders = options.loaders ?? {};
    this.workerEntries = options.workerEntries ?? {};
    this.moduleDirectories = options.moduleDirectories ?? {};
    this.cacheDirectory = path.resolve(options.cacheDirectory);
    this.speakerState = options.speakerState;
    this.mcpEvents = options.mcpEvents;
    this.hostCapabilities = options.hostCapabilities ?? Object.keys(options.capabilityProviders ?? {});
    this.capabilityPool = new SharedCapabilityPool(options.capabilityProviders ?? {});
    this.workers = new WorkerSupervisor(options.workerOptions);
    this.moduleDrainTimeoutMs = options.moduleDrainTimeoutMs ?? 30_000;
    if (!Number.isSafeInteger(this.moduleDrainTimeoutMs) || this.moduleDrainTimeoutMs < 1 || this.moduleDrainTimeoutMs > 120_000) {
      throw new RangeError('moduleDrainTimeoutMs must be between 1 and 120000 milliseconds');
    }
    this.plan = resolveModulePlan(options.manifests, options.enabled, this.hostCapabilities);
    this.manifests = this.plan.manifests;
    this.requested = new Set(options.enabled as ModuleId[]);
  }

  get workerSupervisor(): WorkerSupervisor {
    return this.workers;
  }

  /** Subscribe to host job metadata without activating any module or worker. */
  subscribeJobLifecycle(listener: WorkerJobLifecycleListener): () => void {
    return this.workers.subscribeJobLifecycle(listener);
  }

  status(id: string): ModuleStatus {
    if (!isModuleId(id)) throw new ModuleRuntimeError('unknown_module_id', `Unknown module ID ${id}`);
    const manifest = this.manifests.get(id);
    if (!manifest) return { id, availability: 'not-included', activeJobs: 0 };
    if (!this.plan.enabled.has(id)) return { id, availability: 'disabled', version: manifest.version, activeJobs: 0 };
    const activeJobs = this.workers.activeJobCountFor(id);
    const session = this.sessions.get(id);
    const activeResources = session ? session.leases.size + session.pendingCapabilities + session.workerServices.size : 0;
    const activeCalls = session?.calls ?? 0;
    const availability: ModuleAvailability = activeJobs > 0 || activeResources > 0 || activeCalls > 0 ? 'active' : 'enabled-idle';
    return { id, availability, version: manifest.version, activeJobs };
  }

  statuses(): ModuleStatus[] {
    return MODULE_IDS.map(id => this.status(id));
  }

  /** Enables an included module and its declared dependency closure without importing code. */
  enable(id: string): void {
    this.assertOpen();
    if (!isModuleId(id)) throw new ModuleRuntimeError('unknown_module_id', `Unknown module ID ${id}`);
    if (!this.manifests.has(id))
      throw new ModuleRuntimeError('redeployment_required', `Module ${id} is not included in this profile; redeployment is required`);
    const requested = new Set(this.requested);
    requested.add(id);
    const next = resolveModulePlan([...this.manifests.values()], [...requested], this.hostCapabilityIds());
    this.requested = requested;
    this.plan = next;
  }

  /** Cancels and drains a module before removing its actions, hooks, and capability leases. */
  async disable(id: string): Promise<void> {
    this.assertOpen();
    if (!isModuleId(id)) throw new ModuleRuntimeError('unknown_module_id', `Unknown module ID ${id}`);
    if (!this.manifests.has(id)) return;
    if (!this.plan.enabled.has(id)) return;
    const requested = new Set(this.requested);
    requested.delete(id);
    const providerCapabilities = new Set(this.manifestFor(id).provides);
    const capabilityConsumers = [...this.plan.enabled].filter(
      consumerId => consumerId !== id && this.manifestFor(consumerId).requires.some(capability => providerCapabilities.has(capability)),
    );
    if (capabilityConsumers.length) {
      throw new ModuleRuntimeError(
        'module_dependency_in_use',
        `Cannot disable ${id} while enabled modules require its capabilities: ${capabilityConsumers.join(', ')}`,
      );
    }
    const optionalCapabilityConsumers = [...this.plan.enabled].filter(
      consumerId =>
        consumerId !== id &&
        this.manifestFor(consumerId).optionalRequires?.some(capability => providerCapabilities.has(capability)) &&
        [...providerCapabilities].some(capability => {
          const consumer = this.sessions.get(consumerId);
          return (consumer?.capabilityLeases.get(capability) ?? 0) > 0 || (consumer?.pendingCapabilityIds.get(capability) ?? 0) > 0;
        }),
    );
    if (optionalCapabilityConsumers.length) {
      throw new ModuleRuntimeError(
        'module_dependency_in_use',
        `Cannot disable ${id} while enabled modules hold optional capabilities: ${optionalCapabilityConsumers.join(', ')}`,
      );
    }
    const next = resolveModulePlan([...this.manifests.values()], [...requested], this.hostCapabilityIds());
    if (next.enabled.has(id))
      throw new ModuleRuntimeError('module_dependency_in_use', `Cannot disable ${id} while an enabled module depends on it`);
    const disabled = [...this.plan.enabled].filter(moduleId => !next.enabled.has(moduleId));
    const previousOrder = [...this.plan.order];
    this.requested = requested;
    this.plan = next;
    const errors: unknown[] = [];
    for (const moduleId of previousOrder.reverse().filter(moduleId => disabled.includes(moduleId))) {
      try {
        await this.deactivate(moduleId);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw errors[0];
  }

  /** Imports enabled module code on demand and validates it against metadata. */
  async activate(id: string): Promise<void> {
    this.assertOpen();
    const manifest = this.requireEnabled(id);
    let session = this.sessions.get(manifest.id);
    if (!session) {
      session = {
        id: manifest.id,
        controller: new AbortController(),
        leases: new Set(),
        capabilityLeases: new Map(),
        pendingCapabilityIds: new Map(),
        workerServices: new Set(),
        calls: 0,
        pendingCapabilities: 0,
      };
      this.sessions.set(manifest.id, session);
    }
    if (!session.loaderPromise) {
      const loader = this.loaders[manifest.id];
      if (!loader) {
        if (!session.definition) this.sessions.delete(manifest.id);
        throw new ModuleRuntimeError('module_loader_missing', `No server loader is available for installed module ${manifest.id}`);
      }
      const target = session;
      session.loaderPromise = Promise.resolve().then(async () => {
        const context: ModuleContext = {
          cacheDirectory: path.join(this.cacheDirectory, manifest.id),
          ...(this.speakerState ? { speakerState: this.speakerState } : {}),
          ...(this.mcpEvents && manifest.id === 'mcp' ? { mcpEvents: this.mcpEvents } : {}),
          signal: target.controller.signal,
          acquireCapability: <T>(capabilityId: string) => this.acquireForModule<T>(target, capabilityId),
          createWorkerService: () => this.createWorkerService(target),
        };
        target.context = context;
        const definition = await loader(context);
        if (target.controller.signal.aborted || !this.plan.enabled.has(manifest.id)) {
          await definition?.dispose?.();
          throw new ModuleRuntimeError('module_disabled', `Module ${manifest.id} was disabled during activation`);
        }
        try {
          validateDefinition(manifest, definition);
          this.registerCapabilities(target, definition.capabilities ?? []);
        } catch (error) {
          await this.capabilityPool.unregisterOwner(manifest.id).catch(() => {});
          await definition?.dispose?.();
          throw error;
        }
        target.definition = definition;
        return definition;
      });
    }
    try {
      await session.loaderPromise;
    } catch (error) {
      if (this.sessions.get(manifest.id) === session) {
        await this.releaseCapabilities(session);
        this.sessions.delete(manifest.id);
      }
      throw error;
    }
  }

  actions(id: string): readonly ModuleActionRegistration[] {
    if (!isModuleId(id)) throw new ModuleRuntimeError('unknown_module_id', `Unknown module ID ${id}`);
    const manifest = this.manifests.get(id);
    if (!manifest || !this.plan.enabled.has(id)) return [];
    const definition = this.sessions.get(manifest.id)?.definition;
    return definition?.actions.map(action => ({ id: actionIdFor(manifest.id, action), effect: action.effect })) ?? [];
  }

  contributions(id: string): ModuleDefinition['ui'] {
    if (!isModuleId(id)) throw new ModuleRuntimeError('unknown_module_id', `Unknown module ID ${id}`);
    const manifest = this.manifests.get(id);
    if (!manifest || !this.plan.enabled.has(id)) return [];
    return this.sessions.get(manifest.id)?.definition?.ui ?? [];
  }

  /** HTTP descriptors are visible only after an included, enabled module has been activated and validated. */
  httpContributions(id: string): readonly HttpContributionDescriptor[] {
    if (!isModuleId(id)) throw new ModuleRuntimeError('unknown_module_id', `Unknown module ID ${id}`);
    const manifest = this.manifests.get(id);
    if (!manifest || !this.plan.enabled.has(id)) return [];
    const definition = this.sessions.get(manifest.id)?.definition;
    return (definition?.http ?? []).map(({ handle: _handle, ...descriptor }) => ({ ...descriptor, methods: [...descriptor.methods] }));
  }

  /** Manifest-declared HTTP registrations for enabled modules, available without activating their code. */
  httpRegistrationManifests(): readonly Pick<ModuleManifest, 'id' | 'http'>[] {
    return this.plan.order.map(id => {
      const manifest = this.manifestFor(id);
      return { id, http: (manifest.http ?? []).map(descriptor => ({ ...descriptor, methods: [...descriptor.methods] })) };
    });
  }

  /** Activates enabled modules on demand so action discovery never imports absent/disabled packages. */
  async listActions(host?: ActionHostContext): Promise<ActionDescriptor[]> {
    this.assertOpen();
    const actions: ActionDescriptor[] = [];
    for (const id of this.plan.order) {
      if (id === 'assistant' && host?.caller === 'external-agent') continue;
      try {
        await this.activate(id);
      } catch {
        continue;
      }
      const definition = this.sessions.get(id)?.definition;
      for (const action of definition?.actions ?? []) {
        if (action.authorOnly && host?.caller === 'external-agent') continue;
        if (action.publishingAuthorOnly && host && !host.proposeOwnModuleRecord) continue;
        const job = copyActionJobDescriptor(action);
        actions.push({
          id: actionIdFor(id, action),
          module: id,
          effect: action.effect,
          ...(job ? { job } : {}),
        });
      }
    }
    for (const entry of host?.actions ?? []) {
      if (entry.module !== 'core')
        throw new ModuleRuntimeError('invalid_host_action', 'Host action registry may contain only core-owned actions');
      invalidAction(entry.action);
      if (entry.action.authorOnly && host?.caller === 'external-agent') continue;
      actions.push({ id: actionIdFor('core', entry.action), module: 'core', effect: entry.action.effect });
    }
    const allowedEffects = host?.allowedEffects;
    const filtered = allowedEffects ? actions.filter(action => allowedEffects.includes(action.effect)) : actions;
    const ids = new Set<string>();
    for (const action of filtered) {
      if (ids.has(action.id)) throw new ModuleRuntimeError('duplicate_action_id', `Action ${action.id} is registered more than once`);
      ids.add(action.id);
    }
    return filtered;
  }

  /** JSON Schema of one action visible to this host, or undefined when its validation is not declared. */
  async describeActionInput(actionId: string, host: ActionHostContext): Promise<object | undefined> {
    const descriptor = (await this.listActions(host)).find(action => action.id === actionId);
    if (!descriptor) return undefined;
    const actions =
      descriptor.module === 'core'
        ? (host.actions ?? []).map(entry => entry.action)
        : (this.sessions.get(descriptor.module)?.definition?.actions ?? []);
    return actions.find(action => actionIdFor(descriptor.module, action) === actionId)?.inputSchema.toJSONSchema?.();
  }

  async invokeAction(id: string, actionId: string, input: unknown, host: ActionHostContext): Promise<ActionResult> {
    return this.answerClient(host, admit =>
      this.invokeModuleAction(id, actionId, input, host, host.signal, 0, undefined, false, undefined, admit),
    );
  }

  /** The boundary where an action result leaves for an external client; composition between actions stays complete. */
  private async answerClient(
    host: ActionHostContext,
    run: (admit: (effect: ModuleAction['effect']) => void) => Promise<ActionResult>,
  ): Promise<ActionResult> {
    // Kept from admission: the module may be stopped by the time its result arrives.
    let admitted: ModuleAction['effect'] | undefined;
    const result = await run(effect => {
      admitted = effect;
    });
    if (!host.allowedEffects || host.allowedEffects.includes('read')) return result;
    return discloseResult(result, admitted ?? 'propose', host);
  }

  async invokeHttp(
    moduleId: string,
    contributionId: string,
    request: Request,
    host: ActionHostContext,
    localInference?: LocalInference,
  ): Promise<Response> {
    if (moduleId === 'assistant' && host.caller === 'external-agent') {
      return httpFailure(403, 'external_agent_assistant_denied', 'External agents cannot invoke Assistant');
    }
    let manifest: Readonly<ModuleManifest>;
    try {
      manifest = this.requireEnabled(moduleId);
      await this.activate(moduleId);
    } catch (error) {
      const failure = toMachineError(error);
      return httpFailure(
        failure.code === 'module_disabled' || failure.code === 'redeployment_required' ? 404 : 503,
        failure.code,
        failure.message,
      );
    }
    const session = this.sessions.get(manifest.id);
    const contribution = session?.definition?.http?.find(candidate => candidate.id === contributionId);
    if (!session || session.controller.signal.aborted || !contribution)
      return httpFailure(404, 'http_contribution_not_found', 'HTTP contribution is unavailable');
    if (contribution.access === 'owner' && host.access !== 'owner')
      return httpFailure(403, 'owner_access_required', 'This route requires owner access');
    if (!contribution.methods.includes(request.method as HttpContribution['methods'][number])) {
      return httpFailure(405, 'http_method_not_allowed', 'HTTP method is not allowed for this contribution');
    }
    if (session.calls === 0)
      session.drain = new Promise<void>(resolve => {
        session.finishDrain = resolve;
      });
    session.calls += 1;
    let deferredDrain = false;
    let callFinished = false;
    const finishCall = () => {
      if (callFinished) return;
      callFinished = true;
      session.calls -= 1;
      if (session.calls === 0) {
        session.finishDrain?.();
        session.finishDrain = undefined;
        session.drain = undefined;
      }
    };
    const requestController = new AbortController();
    const signal = AbortSignal.any([session.controller.signal, host.signal, request.signal, requestController.signal]);
    const proposals: ChangeProposal[] = [];
    const changeSets: NativeChangeSetReference[] = [];
    try {
      const relay = moduleId === 'mcp' && contributionId === 'streamable' && host.access === 'owner' ? localInference : undefined;
      const httpHost = relay ? { ...host, [mcpPromptPreview]: true } : host;
      const context = this.createActionContext(
        manifest.id,
        contribution.effect,
        contribution.effect,
        httpHost,
        signal,
        proposals,
        changeSets,
        0,
        false,
        undefined,
        contribution.access === 'public',
        true,
      );
      const response = await contribution.handle(request, context, relay);
      if (signal.aborted) {
        // The response is discarded here, so release its body without letting a slow cancel hold the drain.
        if (response instanceof Response) void response.body?.cancel().catch(() => {});
        return httpFailure(499, 'request_cancelled', 'HTTP request was cancelled');
      }
      if (!(response instanceof Response))
        return httpFailure(502, 'invalid_http_response', 'HTTP contribution returned an invalid response');
      if (!response.body || [204, 205, 304].includes(response.status)) {
        await response.body?.cancel().catch(() => {});
        return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers });
      }
      const reader = response.body.getReader();
      let abortListener: (() => void) | undefined;
      const finish = () => {
        if (abortListener) signal.removeEventListener('abort', abortListener);
        finishCall();
      };
      const trackedBody = new ReadableStream<Uint8Array>({
        start(controller) {
          abortListener = () => {
            void reader.cancel(signal.reason).finally(() => {
              try {
                controller.close();
              } catch {
                /* The consumer already closed the stream. */
              }
              finish();
            });
          };
          signal.addEventListener('abort', abortListener, { once: true });
        },
        async pull(controller) {
          try {
            if (signal.aborted) {
              await reader.cancel(signal.reason).catch(() => {});
              controller.close();
              finish();
              return;
            }
            const chunk = await reader.read();
            if (chunk.done) {
              controller.close();
              finish();
              return;
            }
            controller.enqueue(chunk.value);
          } catch (error) {
            controller.error(error);
            finish();
          }
        },
        async cancel(reason) {
          requestController.abort(reason);
          await reader.cancel(reason).catch(() => {});
          finish();
        },
      });
      deferredDrain = true;
      return new Response(trackedBody, { status: response.status, statusText: response.statusText, headers: response.headers });
    } catch (error) {
      const failure = toMachineError(error);
      const status = failure.code === 'action_effect_denied' ? 403 : failure.code === 'module_disabled' ? 503 : 500;
      return httpFailure(status, failure.code, failure.message);
    } finally {
      if (!deferredDrain) finishCall();
    }
  }

  private async invokeModuleAction(
    id: string,
    requestedActionId: string,
    input: unknown,
    host: ActionHostContext & { [mcpPromptPreview]?: boolean },
    parentSignal: AbortSignal,
    depth: number,
    inheritedEffect?: ModuleAction['effect'],
    domainJobTracked = false,
    progressSink?: DomainJobProgressSink,
    admit?: (effect: ModuleAction['effect']) => void,
  ): Promise<ActionResult> {
    const snapshot = host?.reader?.snapshot;
    let session: ModuleSession | undefined;
    let callStarted = false;
    try {
      // The admitted MCP tool can only compose the preview at the first level.
      // Discovery, direct calls and nested Assistant invocations remain denied.
      const preview = host[mcpPromptPreview] && depth === 1 && requestedActionId === 'assistant.context.prompt.preview';
      if (id === 'assistant' && host.caller === 'external-agent' && !preview) {
        throw new ModuleRuntimeError('external_agent_assistant_denied', 'External agents cannot invoke Assistant');
      }
      if (depth > 16) throw new ModuleRuntimeError('action_recursion_limit', 'Nested action limit exceeded');
      const manifest = this.requireEnabled(id);
      await this.activate(manifest.id);
      session = this.sessions.get(manifest.id);
      if (!session || session.controller.signal.aborted)
        throw new ModuleRuntimeError('module_disabled', `Module ${manifest.id} is disabled`);
      const definition = session.definition;
      if (!definition) throw new ModuleRuntimeError('module_disabled', `Module ${manifest.id} is not active`);
      const action = definition.actions.find(
        candidate => candidate.id === requestedActionId || actionIdFor(manifest.id, candidate) === requestedActionId,
      );
      if (!action) throw new ModuleRuntimeError('action_not_found', `Action ${requestedActionId} is unavailable`);
      if (action.authorOnly && host.caller === 'external-agent') {
        throw new ModuleRuntimeError('action_author_only', `Action ${requestedActionId} is reserved for the author`);
      }
      if (!effectAdmitted(host, action.effect)) {
        throw new ModuleRuntimeError('action_effect_denied', `Action ${requestedActionId} exceeds the host's allowed effect scope`);
      }
      const policy = preview ? 'compute' : (inheritedEffect ?? action.effect);
      if (!this.effectAllowed(policy, action.effect))
        throw new ModuleRuntimeError('action_effect_denied', `Action ${actionIdFor(manifest.id, action)} exceeds its caller's effect`);
      admit?.(action.effect);
      const parsed = action.inputSchema.parse(input);
      const activeSession = session;
      if (session.calls === 0)
        session.drain = new Promise<void>(resolve => {
          activeSession.finishDrain = resolve;
        });
      session.calls += 1;
      callStarted = true;
      const actionSignal = AbortSignal.any([session.controller.signal, host.signal, parentSignal]);
      if (actionSignal.aborted) throw new ModuleRuntimeError('action_cancelled', 'Action was cancelled');
      const job = copyActionJobDescriptor(action);
      const track = job && !domainJobTracked ? host.trackDomainJob : undefined;
      const trackingActive = domainJobTracked || track !== undefined;
      const executeAction = async (actionProgressSink?: DomainJobProgressSink): Promise<ActionResult> => {
        try {
          if (actionSignal.aborted) throw new ModuleRuntimeError('action_cancelled', 'Action was cancelled');
          const proposals: ChangeProposal[] = [];
          const changeSets: NativeChangeSetReference[] = [];
          const context = this.createActionContext(
            manifest.id,
            action.effect,
            policy,
            host,
            actionSignal,
            proposals,
            changeSets,
            depth,
            trackingActive,
            actionProgressSink,
          );
          const result = await action.invoke(parsed, context);
          if (actionSignal.aborted) throw new ModuleRuntimeError('action_cancelled', 'Action was cancelled');
          const validated = this.validateActionResult(action, result, host.reader.snapshot);
          return withRegistrations(validated, proposals, changeSets);
        } catch (error) {
          return actionFailure(host.reader.snapshot, toMachineError(error));
        }
      };
      if (track && job) {
        const descriptor: ActionDescriptor & { job: NonNullable<ActionDescriptor['job']> } = {
          id: actionIdFor(manifest.id, action),
          module: manifest.id,
          effect: action.effect,
          job,
        };
        let execution: Promise<ActionResult> | undefined;
        let trackerSettled = false;
        const execute: DomainJobActionExecutor = reportProgress => {
          if (trackerSettled && !execution)
            return Promise.reject(
              new ModuleRuntimeError('action_tracking_closed', 'Domain job tracking ended before action execution started'),
            );
          execution ??= executeAction(reportProgress);
          return execution;
        };
        try {
          const trackedResult = await track(descriptor, host.reader.snapshot, actionSignal, execute);
          trackerSettled = true;
          // Keep the module call counted through an execution the host started in the background.
          if (execution) await execution;
          return trackedResult;
        } finally {
          trackerSettled = true;
          // Preserve module drain accounting if a tracking callback fails after starting the action.
          if (execution) await execution.catch(() => {});
        }
      }
      return await executeAction(progressSink);
    } catch (error) {
      if (!snapshot) throw error;
      return actionFailure(snapshot, toMachineError(error));
    } finally {
      if (callStarted && session) {
        session.calls -= 1;
        if (session.calls === 0) {
          session.finishDrain?.();
          session.finishDrain = undefined;
          session.drain = undefined;
        }
      }
    }
  }

  private async invokeCoreAction(
    requestedActionId: string,
    input: unknown,
    host: ActionHostContext,
    parentSignal: AbortSignal,
    depth: number,
    inheritedEffect?: ModuleAction['effect'],
    domainJobTracked = false,
    progressSink?: DomainJobProgressSink,
    admit?: (effect: ModuleAction['effect']) => void,
  ): Promise<ActionResult> {
    const snapshot = host.reader.snapshot;
    try {
      if (depth > 16) throw new ModuleRuntimeError('action_recursion_limit', 'Nested action limit exceeded');
      if (parentSignal.aborted || host.signal.aborted) throw new ModuleRuntimeError('action_cancelled', 'Action was cancelled');
      const registrations = host.actions ?? [];
      if (registrations.some(entry => entry.module !== 'core'))
        throw new ModuleRuntimeError('invalid_host_action', 'Host action registry may contain only core-owned actions');
      const registryIds = registrations.map(entry => {
        invalidAction(entry.action);
        return actionIdFor('core', entry.action);
      });
      if (new Set(registryIds).size !== registryIds.length)
        throw new ModuleRuntimeError('duplicate_action_id', 'Host action registry contains duplicate IDs');
      const action = registrations.find(entry => actionIdFor('core', entry.action) === requestedActionId)?.action;
      if (!action) throw new ModuleRuntimeError('action_not_found', `Core action ${requestedActionId} is unavailable`);
      invalidAction(action);
      if (action.authorOnly && host.caller === 'external-agent') {
        throw new ModuleRuntimeError('action_author_only', `Core action ${requestedActionId} is reserved for the author`);
      }
      if (!effectAdmitted(host, action.effect)) {
        throw new ModuleRuntimeError('action_effect_denied', `Core action ${requestedActionId} exceeds the host's allowed effect scope`);
      }
      const policy = inheritedEffect ?? action.effect;
      if (!this.effectAllowed(policy, action.effect))
        throw new ModuleRuntimeError('action_effect_denied', `Core action ${requestedActionId} exceeds its caller's effect`);
      admit?.(action.effect);
      const parsed = action.inputSchema.parse(input);
      const signal = AbortSignal.any([host.signal, parentSignal]);
      const proposals: ChangeProposal[] = [];
      const changeSets: NativeChangeSetReference[] = [];
      const context = this.createActionContext(
        'core',
        action.effect,
        policy,
        host,
        signal,
        proposals,
        changeSets,
        depth,
        domainJobTracked,
        progressSink,
      );
      const result = await action.invoke(parsed, context);
      if (signal.aborted) throw new ModuleRuntimeError('action_cancelled', 'Action was cancelled');
      const validated = this.validateActionResult(action, result, snapshot);
      return withRegistrations(validated, proposals, changeSets);
    } catch (error) {
      return actionFailure(snapshot, toMachineError(error));
    }
  }

  private async invokeComposedAction(
    actionId: string,
    input: unknown,
    host: ActionHostContext,
    signal: AbortSignal,
    depth: number,
    inheritedEffect: ModuleAction['effect'],
    domainJobTracked: boolean,
    progressSink?: DomainJobProgressSink,
    admit?: (effect: ModuleAction['effect']) => void,
  ): Promise<ActionResult> {
    const separator = actionId.indexOf('.');
    if (separator < 1 || separator === actionId.length - 1) {
      return actionFailure(host.reader.snapshot, machineError('action_not_found', `Namespaced action ${actionId} is unavailable`));
    }
    const owner = actionId.slice(0, separator);
    if (owner === 'core')
      return this.invokeCoreAction(actionId, input, host, signal, depth, inheritedEffect, domainJobTracked, progressSink, admit);
    if (!isModuleId(owner))
      return actionFailure(host.reader.snapshot, machineError('action_not_found', `Namespaced action ${actionId} is unavailable`));
    return this.invokeModuleAction(owner, actionId, input, host, signal, depth, inheritedEffect, domainJobTracked, progressSink, admit);
  }

  private effectAllowed(parent: ModuleAction['effect'], child: ModuleAction['effect']): boolean {
    if (parent === 'read') return child === 'read';
    if (parent === 'compute') return child !== 'propose';
    return true;
  }

  private ownModuleRecordPorts(
    moduleId: ModuleId | 'core',
    effect: ModuleAction['effect'],
    inheritedEffect: ModuleAction['effect'],
    host: ActionHostContext,
    signal: AbortSignal,
    publicContribution: boolean,
  ): Pick<ModuleActionContext, 'readOwnModuleRecord' | 'proposeOwnModuleRecord'> {
    const admitted = host.access === 'owner' || (publicContribution && host.access === 'public');
    if (moduleId === 'core' || !admitted || (!host.readOwnModuleRecord && !host.proposeOwnModuleRecord)) return {};
    const snapshot = Object.freeze({ projectId: host.reader.snapshot.projectId, projectVersion: host.reader.snapshot.projectVersion });
    const access = publicContribution ? 'public' : 'owner';
    const caller = publicContribution ? 'external-agent' : host.caller;
    const scope: OwnModuleRecordScope = Object.freeze({ moduleId, snapshot, access, effect, ...(caller ? { caller } : {}) });
    const assertActive = () => {
      if (signal.aborted) throw new ModuleRuntimeError('action_cancelled', 'Action was cancelled');
      if (snapshot.projectId !== host.projectId || !sameSnapshot(snapshot, host.reader.snapshot)) {
        throw new ModuleRuntimeError('action_snapshot_mismatch', 'Module record access does not belong to the action snapshot');
      }
    };
    const canPropose =
      access === 'owner' &&
      caller !== 'external-agent' &&
      effect === 'propose' &&
      inheritedEffect === 'propose' &&
      (!host.allowedEffects || host.allowedEffects.includes('propose'));
    const { readOwnModuleRecord, proposeOwnModuleRecord } = host;
    return {
      ...(readOwnModuleRecord
        ? {
            readOwnModuleRecord: async key => {
              assertActive();
              const record = await readOwnModuleRecord.call(host, scope, key, signal);
              assertActive();
              return record && { value: record.value, version: record.version };
            },
          }
        : {}),
      ...(canPropose && proposeOwnModuleRecord
        ? {
            proposeOwnModuleRecord: async ({ key, value, expectedVersion, idempotencyKey }) => {
              assertActive();
              const reference = await proposeOwnModuleRecord.call(host, scope, { key, value, expectedVersion, idempotencyKey }, signal);
              assertActive();
              if (reference.projectId !== snapshot.projectId) {
                throw new ModuleRuntimeError('action_snapshot_mismatch', 'Module record proposal belongs to another project');
              }
              return { id: reference.id, projectId: reference.projectId };
            },
          }
        : {}),
    };
  }

  private createActionContext(
    moduleId: ModuleId | 'core',
    effect: ModuleAction['effect'],
    inheritedEffect: ModuleAction['effect'],
    host: ActionHostContext,
    signal: AbortSignal,
    proposals: ChangeProposal[],
    changeSets: NativeChangeSetReference[],
    depth: number,
    domainJobTracked: boolean,
    progressSink?: DomainJobProgressSink,
    publicContribution = false,
    servesClient = false,
  ): ModuleActionContext {
    return {
      projectId: host.projectId,
      reader: host.reader,
      signal,
      ...(servesClient && host.eventPrincipal ? { eventPrincipal: host.eventPrincipal } : {}),
      ...(servesClient && host.authorizeResult ? { authorizeResult: host.authorizeResult } : {}),
      ...(servesClient && host.projectSelectionRequired ? { projectSelectionRequired: true } : {}),
      ...(servesClient && host.mcpDelegations ? { mcpDelegations: host.mcpDelegations } : {}),
      ...this.ownModuleRecordPorts(moduleId, effect, inheritedEffect, host, signal, publicContribution),
      ...(progressSink
        ? {
            reportProgress: async (progress: number) => {
              if (!Number.isFinite(progress)) throw new ModuleRuntimeError('invalid_job_progress', 'Domain job progress must be finite');
              if (signal.aborted) throw new ModuleRuntimeError('action_cancelled', 'Action was cancelled');
              await progressSink(Math.max(0, Math.min(1, progress)));
              if (signal.aborted) throw new ModuleRuntimeError('action_cancelled', 'Action was cancelled');
            },
          }
        : {}),
      invoke: async (actionId, input, callSignal) => {
        const invocationSignal = callSignal ? AbortSignal.any([signal, callSignal]) : signal;
        if (invocationSignal.aborted) return actionFailure(host.reader.snapshot, machineError('action_cancelled', 'Action was cancelled'));
        if (host.access === 'public')
          return actionFailure(
            host.reader.snapshot,
            machineError('public_action_unavailable', 'Public routes cannot invoke composed actions'),
          );
        // A contribution composes for its client; an action composes for itself.
        const composedHost: ComposedHost = !servesClient && inheritedEffect === 'propose' ? { ...host, [composedByProposal]: true } : host;
        const compose = async (admit?: (effect: ModuleAction['effect']) => void): Promise<ActionResult> => {
          const composed = await this.invokeComposedAction(
            actionId,
            input,
            composedHost,
            invocationSignal,
            depth + 1,
            inheritedEffect,
            domainJobTracked,
            progressSink,
            admit,
          );
          if (invocationSignal.aborted)
            return actionFailure(host.reader.snapshot, machineError('action_cancelled', 'Action was cancelled'));
          if (composed.ok && composed.proposals?.length) proposals.push(...composed.proposals);
          if (composed.ok && composed.changeSets?.length) changeSets.push(...composed.changeSets);
          return composed;
        };
        return servesClient ? this.answerClient(host, compose) : compose();
      },
      listActions: () => (host.access === 'public' ? Promise.resolve([]) : this.listActions(host)),
      describeActionInput: actionId => (host.access === 'public' ? Promise.resolve(undefined) : this.describeActionInput(actionId, host)),
      linkedReader: async projectId => {
        if (signal.aborted) throw new ModuleRuntimeError('action_cancelled', 'Action was cancelled');
        if (host.access === 'public') throw new ModuleRuntimeError('public_access_restricted', 'Public routes cannot read linked projects');
        if (!host.linkedReader)
          throw new ModuleRuntimeError('linked_project_unavailable', 'No linked project reader is registered for this host');
        const reader = await host.linkedReader(projectId);
        if (!reader || typeof reader.read !== 'function' || typeof reader.list !== 'function' || reader.snapshot?.projectId !== projectId) {
          throw new ModuleRuntimeError('linked_project_unavailable', 'Linked project is unavailable for this owner');
        }
        if (signal.aborted) throw new ModuleRuntimeError('action_cancelled', 'Action was cancelled');
        return reader;
      },
      ...(effect === 'propose' && inheritedEffect === 'propose' && host.access !== 'public' && host.findProposal
        ? {
            // A module reads back only the proposals that carry its own evidence.
            findProposal: async (proposalId: string) => {
              const proposal = await host.findProposal?.(proposalId);
              if (!proposal?.evidence?.some(item => item.module === moduleId)) return undefined;
              // A replay answers with the registered proposal just as the first call did.
              proposals.push(proposal);
              return proposal;
            },
          }
        : {}),
      ...(effect === 'propose' && inheritedEffect === 'propose' && host.access !== 'public' && moduleId !== 'core' && host.findChangeSet
        ? {
            findChangeSet: async (proposalId: string) => {
              const found = await host.findChangeSet?.(moduleId, proposalId);
              if (!found) return undefined;
              if (found.reference.projectId !== host.reader.snapshot.projectId)
                throw new ModuleRuntimeError('action_snapshot_mismatch', 'Proposal coordinator returned another project');
              // A replay answers with the registered ChangeSet just as the first call did.
              changeSets.push(found.reference);
              return found;
            },
          }
        : {}),
      ...(moduleId !== 'core' && host.proposeChangeSet
        ? {
            proposeChangeSet: async (input, callSignal) => {
              const proposalSignal = callSignal ? AbortSignal.any([signal, callSignal]) : signal;
              if (proposalSignal.aborted) throw new ModuleRuntimeError('action_cancelled', 'Action was cancelled');
              if (host.access === 'public' || (host.allowedEffects && !host.allowedEffects.includes('propose')))
                throw new ModuleRuntimeError('action_effect_denied', "The host's allowed effect scope does not include proposals");
              if (effect !== 'propose' || inheritedEffect !== 'propose')
                throw new ModuleRuntimeError('action_effect_denied', `Action ${moduleId} is not allowed to propose changes`);
              const reference = await host.proposeChangeSet?.(moduleId, input, proposalSignal);
              if (proposalSignal.aborted) throw new ModuleRuntimeError('action_cancelled', 'Action was cancelled');
              if (!reference || reference.projectId !== host.reader.snapshot.projectId)
                throw new ModuleRuntimeError('action_snapshot_mismatch', 'Proposal coordinator returned another project');
              changeSets.push(reference);
              return reference;
            },
          }
        : {}),
      propose: async (operations, evidence, proposalId, callSignal) => {
        const proposalSignal = callSignal ? AbortSignal.any([signal, callSignal]) : signal;
        if (proposalSignal.aborted) throw new ModuleRuntimeError('action_cancelled', 'Action was cancelled');
        if (host.allowedEffects && !host.allowedEffects.includes('propose'))
          throw new ModuleRuntimeError('action_effect_denied', "The host's allowed effect scope does not include proposals");
        if (effect !== 'propose' || inheritedEffect !== 'propose')
          throw new ModuleRuntimeError('action_effect_denied', `Action ${moduleId} is not allowed to propose changes`);
        for (const operation of operations) this.assertOperationSnapshot(operation, host.reader.snapshot);
        const proposal = await host.propose(operations, evidence, proposalId, proposalSignal);
        if (proposalSignal.aborted) throw new ModuleRuntimeError('action_cancelled', 'Action was cancelled');
        if (!sameSnapshot(proposal.snapshot, host.reader.snapshot))
          throw new ModuleRuntimeError('action_snapshot_mismatch', 'Proposal coordinator returned a different snapshot');
        proposals.push(proposal);
        return proposal;
      },
      runJob: async <T>(request: JobRequest, requestSignal?: AbortSignal): Promise<JobOutcome<T>> => {
        if (effect === 'read' || inheritedEffect === 'read')
          return {
            ok: false,
            id: request.id,
            snapshot: request.snapshot,
            error: machineError('action_effect_denied', `Action ${moduleId} is not allowed to run jobs`),
          };
        if (moduleId === 'core' || request.module !== moduleId || !sameSnapshot(request.snapshot, host.reader.snapshot)) {
          return {
            ok: false,
            id: request.id,
            snapshot: request.snapshot,
            error: machineError('job_identity_mismatch', 'Job module or snapshot does not match the active action'),
          };
        }
        const jobSignal = requestSignal ? AbortSignal.any([signal, requestSignal]) : signal;
        if (jobSignal.aborted)
          return { ok: false, id: request.id, snapshot: request.snapshot, error: machineError('job_cancelled', 'Job was cancelled') };
        return this.runJob<T>(request, jobSignal);
      },
    };
  }

  async runJob<T = unknown>(request: JobRequest, signal?: AbortSignal): Promise<JobOutcome<T>> {
    let manifest: Readonly<ModuleManifest>;
    try {
      manifest = this.requireEnabled(request.module);
    } catch (error) {
      return { ok: false, id: request.id, snapshot: request.snapshot, error: toMachineError(error) };
    }
    if (request.moduleVersion !== manifest.version) {
      return {
        ok: false,
        id: request.id,
        snapshot: request.snapshot,
        error: machineError(
          'module_version_mismatch',
          `Job requests module ${request.moduleVersion}; installed version is ${manifest.version}`,
        ),
      };
    }
    const workerEntry = this.workerEntries[manifest.id] ?? this.resolveWorkerEntry(manifest);
    if (!workerEntry)
      return {
        ok: false,
        id: request.id,
        snapshot: request.snapshot,
        error: machineError('worker_unavailable', `Module ${manifest.id} has no installed worker entry`),
      };
    try {
      await this.activate(manifest.id);
    } catch (error) {
      return { ok: false, id: request.id, snapshot: request.snapshot, error: toMachineError(error) };
    }
    const session = this.sessions.get(manifest.id);
    if (!session || session.controller.signal.aborted || !this.plan.enabled.has(manifest.id)) {
      return {
        ok: false,
        id: request.id,
        snapshot: request.snapshot,
        error: machineError('module_disabled', `Module ${manifest.id} was disabled before the job started`),
      };
    }
    const jobSignal = signal ? AbortSignal.any([session.controller.signal, signal]) : session.controller.signal;
    return this.workers.run<T>(request, workerEntry, jobSignal);
  }

  async cancel(id: string): Promise<boolean> {
    return this.workers.cancel(id);
  }

  async shutdown(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.requested.clear();
    const previousOrder = [...this.plan.order].reverse();
    this.plan = resolveModulePlan([...this.manifests.values()], [], this.hostCapabilities);
    const errors: unknown[] = [];
    for (const id of previousOrder) {
      try {
        await this.deactivate(id);
      } catch (error) {
        errors.push(error);
      }
    }
    for (const id of this.sessions.keys()) {
      try {
        await this.deactivate(id);
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      await this.workers.shutdown();
    } catch (error) {
      errors.push(error);
    }
    try {
      await this.capabilityPool.close();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length) throw errors[0];
  }

  private assertOpen(): void {
    if (this.shuttingDown) throw new ModuleRuntimeError('runtime_shutdown', 'Module runtime is shut down', true);
  }

  private requireEnabled(value: string): Readonly<ModuleManifest> {
    if (!isModuleId(value)) throw new ModuleRuntimeError('unknown_module_id', `Unknown module ID ${value}`);
    const manifest = this.manifests.get(value);
    if (!manifest)
      throw new ModuleRuntimeError('redeployment_required', `Module ${value} is not included in this profile; redeployment is required`);
    if (!this.plan.enabled.has(value)) throw new ModuleRuntimeError('module_disabled', `Module ${value} is disabled`);
    return manifest;
  }

  private manifestFor(id: ModuleId): Readonly<ModuleManifest> {
    const manifest = this.manifests.get(id);
    if (!manifest)
      throw new ModuleRuntimeError('redeployment_required', `Module ${id} is not included in this profile; redeployment is required`);
    return manifest;
  }

  private hostCapabilityIds(): readonly string[] {
    return this.hostCapabilities;
  }

  private async acquireForModule<T>(session: ModuleSession, id: string): Promise<{ value: T; release(): Promise<void> }> {
    if (session.controller.signal.aborted || !this.plan.enabled.has(session.id)) {
      throw new ModuleRuntimeError('module_disabled', `Module ${session.id} is disabled`);
    }
    const manifest = this.manifestFor(session.id);
    const optional = manifest.optionalRequires?.includes(id) ?? false;
    if (!manifest.requires.includes(id) && !manifest.provides.includes(id) && !optional) {
      throw new ModuleRuntimeError('undeclared_capability', `Module ${session.id} did not declare required capability ${id}`);
    }
    const owner = this.providerFor(id);
    if (optional && ((!owner && !this.hostCapabilities.includes(id)) || (owner && !this.plan.enabled.has(owner)))) {
      throw new ModuleRuntimeError('optional_capability_unavailable', `Optional capability ${id} is not enabled in this profile`);
    }
    if (session.loaderPromise && !session.definition) {
      throw new ModuleRuntimeError(
        'module_initialization_capability_acquire',
        `Module ${session.id} cannot acquire capabilities while its definition is loading`,
      );
    }
    session.pendingCapabilities += 1;
    session.pendingCapabilityIds.set(id, (session.pendingCapabilityIds.get(id) ?? 0) + 1);
    if (session.pendingCapabilities === 1) {
      session.capabilityDrain = new Promise<void>(resolve => {
        session.finishCapabilityDrain = resolve;
      });
    }
    let lease: CapabilityLease<T>;
    try {
      if (owner && owner !== session.id) await this.activate(owner);
      lease = await this.capabilityPool.acquire<T>(id, session.controller.signal);
    } finally {
      session.pendingCapabilities -= 1;
      const pendingCount = (session.pendingCapabilityIds.get(id) ?? 1) - 1;
      if (pendingCount <= 0) session.pendingCapabilityIds.delete(id);
      else session.pendingCapabilityIds.set(id, pendingCount);
      if (session.pendingCapabilities === 0) {
        session.finishCapabilityDrain?.();
        session.finishCapabilityDrain = undefined;
        session.capabilityDrain = undefined;
      }
    }
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      session.leases.delete(release);
      const leaseCount = (session.capabilityLeases.get(id) ?? 1) - 1;
      if (leaseCount <= 0) session.capabilityLeases.delete(id);
      else session.capabilityLeases.set(id, leaseCount);
      await lease.release();
    };
    if (session.controller.signal.aborted || !this.plan.enabled.has(session.id)) {
      await release();
      throw new ModuleRuntimeError('module_disabled', `Module ${session.id} was disabled while acquiring ${id}`);
    }
    session.leases.add(release);
    session.capabilityLeases.set(id, (session.capabilityLeases.get(id) ?? 0) + 1);
    return { value: lease.value, release };
  }

  private async releaseCapabilities(session: ModuleSession): Promise<void> {
    await Promise.all([...session.leases].map(release => release()));
  }

  private providerFor(id: string): ModuleId | undefined {
    for (const manifest of this.manifests.values()) if (manifest.provides.includes(id)) return manifest.id;
    return undefined;
  }

  private registerCapabilities(session: ModuleSession, definitions: readonly CapabilityDefinition[]): void {
    const context = session.context;
    if (!context) throw new ModuleRuntimeError('invalid_module_definition', `Module ${session.id} has no activation context`);
    for (const capability of definitions) {
      this.capabilityPool.register(
        capability.id,
        capability.version,
        {
          create: () => capability.create(context),
          dispose: value => capability.dispose?.(value),
        },
        session.id,
      );
    }
  }

  private async createWorkerService(session: ModuleSession): Promise<WorkerService> {
    if (session.controller.signal.aborted || !this.plan.enabled.has(session.id)) {
      throw new ModuleRuntimeError('module_disabled', `Module ${session.id} is disabled`);
    }
    const manifest = this.manifestFor(session.id);
    const workerEntry = this.workerEntries[session.id] ?? this.resolveWorkerEntry(manifest);
    if (!workerEntry) throw new ModuleRuntimeError('worker_unavailable', `Module ${session.id} has no installed worker entry`);
    const service = await this.workers.createService(session.id, manifest.version, workerEntry, session.controller.signal);
    if (session.controller.signal.aborted || !this.plan.enabled.has(session.id)) {
      await service.dispose();
      throw new ModuleRuntimeError('module_disabled', `Module ${session.id} was disabled while starting its worker service`);
    }
    let released = false;
    const tracked: WorkerService = {
      request: (request, signal) => service.request(request, signal),
      cancel: jobId => service.cancel(jobId),
      dispose: async () => {
        if (released) return;
        released = true;
        session.workerServices.delete(tracked);
        await service.dispose();
      },
    };
    session.workerServices.add(tracked);
    return tracked;
  }

  private async deactivate(id: ModuleId): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) return;
    if (session.deactivating) return session.deactivating;
    session.deactivating = (async () => {
      session.controller.abort();
      const errors: unknown[] = [];
      try {
        await this.workers.cancelModule(id);
      } catch (error) {
        errors.push(error);
      }
      const drains: Promise<unknown>[] = [];
      if (session.loaderPromise) drains.push(session.loaderPromise.catch(() => undefined));
      if (session.calls > 0 && session.drain) drains.push(session.drain);
      if (session.pendingCapabilities > 0 && session.capabilityDrain) drains.push(session.capabilityDrain);
      if (drains.length) {
        let timer: NodeJS.Timeout | undefined;
        const drained = await Promise.race([
          Promise.all(drains).then(() => true),
          new Promise<boolean>(resolve => {
            timer = setTimeout(() => resolve(false), this.moduleDrainTimeoutMs);
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (!drained)
          errors.push(
            new ModuleRuntimeError('module_drain_timeout', `Module ${id} did not drain within ${this.moduleDrainTimeoutMs} ms`, true),
          );
      }
      try {
        await this.releaseCapabilities(session);
      } catch (error) {
        errors.push(error);
      }
      for (const service of [...session.workerServices]) {
        try {
          await service.dispose();
        } catch (error) {
          errors.push(error);
        }
      }
      try {
        await this.capabilityPool.unregisterOwner(id);
      } catch (error) {
        errors.push(error);
      }
      try {
        await session.definition?.dispose();
      } catch (error) {
        errors.push(error);
      }
      if (this.sessions.get(id) === session) this.sessions.delete(id);
      if (errors.length) throw errors[0];
    })();
    return session.deactivating;
  }

  private resolveWorkerEntry(manifest: Readonly<ModuleManifest>): string | undefined {
    if (!manifest.workerEntry) return undefined;
    const root = this.moduleDirectories[manifest.id] ?? process.cwd();
    return path.resolve(root, manifest.workerEntry);
  }

  private assertOperationSnapshot(operation: ChangeOperation, snapshot: SnapshotId): void {
    if (!operation || operation.baseProjectVersion !== snapshot.projectVersion || operation.projectId !== snapshot.projectId) {
      throw new ModuleRuntimeError('action_snapshot_mismatch', 'Proposed operation does not belong to the action snapshot');
    }
  }

  private validateActionResult(action: ModuleAction, value: unknown, snapshot: SnapshotId): ActionResult {
    if (
      !value ||
      typeof value !== 'object' ||
      typeof (value as ActionResult).ok !== 'boolean' ||
      !sameSnapshot((value as ActionResult).snapshot, snapshot)
    ) {
      return actionFailure(
        snapshot,
        machineError('action_snapshot_mismatch', `Action ${action.id} returned an invalid or different snapshot`),
      );
    }
    const result = value as ActionResult;
    if (!result.ok) {
      const error = result.error;
      if (!error || typeof error.code !== 'string' || typeof error.message !== 'string' || typeof error.retryable !== 'boolean') {
        return actionFailure(snapshot, machineError('invalid_action_result', `Action ${action.id} returned an invalid error`));
      }
      return { ok: false, snapshot, error: machineError(error.code, error.message, error.retryable) };
    }
    try {
      return { ok: true, snapshot, data: action.outputSchema.parse(result.data) };
    } catch (error) {
      return actionFailure(
        snapshot,
        machineError('invalid_action_output', error instanceof Error ? error.message : `Action ${action.id} returned invalid output`),
      );
    }
  }
}
