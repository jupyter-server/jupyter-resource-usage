import React, { useRef, useState, useEffect } from 'react';
import { ReactWidget, ISessionContext } from '@jupyterlab/apputils';
import { IChangedArgs, Time } from '@jupyterlab/coreutils';
import { Kernel } from '@jupyterlab/services';
import type { ServerConnection } from '@jupyterlab/services';
import { TranslationBundle } from '@jupyterlab/translation';
import { requestAPI } from './handler';
import { KernelUsagePanel } from './panel';
import useInterval from './useInterval';
import { formatForDisplay, isNumber, MEMORY_UNIT_LIMITS } from './format';
import { ResourceUsage } from './model';
import {
  addMemorySample,
  IRunningCell,
  RunningCellTracker,
} from './runningCell';
import { IWidgetWithSession } from './types';
import { KernelWidgetTracker } from './tracker';

/**
 * Host memory as reported by the kernel (psutil's `virtual_memory()`).
 * Which fields exist depends on the platform: e.g. `wired` is macOS only.
 */
type HostVirtualMemory = {
  active?: number;
  available?: number;
  free?: number;
  inactive?: number;
  percent?: number;
  total?: number;
  used?: number;
  wired?: number;
};

/**
 * The content of a `usage_reply`. Every field is optional: a kernel only
 * reports what it can measure. For example ipykernel without psutil only
 * sends `hostname`, `pid` and `cpu_count`.
 */
type Usage = {
  timestamp: Date;
  kernel_id: string;
  hostname?: string;
  kernel_cpu?: number;
  kernel_memory?: number;
  pid?: number;
  host_cpu_percent?: number;
  cpu_count?: number;
  host_usage_flag?: boolean;
  host_virtual_memory?: HostVirtualMemory;
};

const POLL_INTERVAL_SEC = 5;

/**
 * A first sample taken later than this after the cell started is not shown as
 * the memory at the start: two polls, so one slow reply is still allowed.
 */
const FIRST_SAMPLE_MAX_DELAY = 2 * POLL_INTERVAL_SEC * 1000;

/**
 * The IPyKernel version the panel asks for, in the kernel's and in the
 * server's environment. It is the version the server checks for in its own
 * environment (see `USAGE_IS_SUPPORTED` in `api.py`).
 */
const MIN_IPYKERNEL_VERSION = '6.9.0';

const KERNEL_USAGE_CLASS = 'jp-KernelUsage-content';
const TIMEOUT_CLASS = 'jp-KernelUsage-timedOut';
const NOT_AVAILABLE_CLASS = 'jp-KernelUsage-notAvailable';
const RUNNING_CLASS = 'jp-KernelUsage-running';

/**
 * Statuses of a restarting kernel. The values of the previous process are
 * cleared, no requests are sent, and the panel shows that the kernel is
 * restarting until the restart is over: when the status becomes one of
 * `AFTER_RESTART_STATUSES`, or when JupyterLab has finished the restart,
 * whether it worked or not (it then signals a change to the same kernel).
 */
const RESTARTING_STATUSES: ReadonlySet<Kernel.Status> = new Set<Kernel.Status>([
  'restarting',
  'autorestarting',
]);

/**
 * Statuses that end a restart. After a successful restart JupyterLab
 * reconnects to the kernel and sets `unknown`, and the new process sends
 * `starting`. `busy` and `idle` don't end it: until the server stops it, the
 * previous process can still send them, and it would answer a request with
 * its old values.
 */
const AFTER_RESTART_STATUSES: ReadonlySet<Kernel.Status> =
  new Set<Kernel.Status>(['unknown', 'starting']);

/**
 * Statuses of a kernel that is stopping or has stopped: no requests are sent.
 */
const STOPPED_STATUSES: ReadonlySet<Kernel.Status> = new Set<Kernel.Status>([
  'terminating',
  'dead',
]);

/**
 * Reasons for lack of usage data.
 */
namespace NoUsageReason {
  /**
   * The server doesn't send `usage_request` to kernels
   * (it found no IPyKernel >= 6.9.0 in its own environment).
   *
   * Decided by the server, so it is certain: it stays until the server is
   * updated, and is kept when the kernel restarts. Kept apart from `no_reply`
   * because the two are cleared and explained differently.
   */
  export interface INotSupported {
    reason: 'not_supported';
    kernel_version: string | null;
  }
  /**
   * The kernel never answered, although it was idle when asked: it doesn't
   * handle `usage_request`.
   *
   * This is the panel's own guess and can be wrong, e.g. if a supported
   * kernel was very slow that one time. So it is cleared when the kernel
   * restarts (see `resetKernel`).
   */
  export interface INoReply {
    reason: 'no_reply';
  }
  /**
   * The kernel didn't answer within the server's timeout.
   */
  export interface ITimeout {
    reason: 'timeout';
  }
  /**
   * The request to the server failed.
   */
  export interface IRequestFailed {
    reason: 'request_failed';
  }
  export interface INoKernelWidget {
    reason: 'no_kernel_widget';
  }
  export interface INoKernel {
    reason: 'no_kernel';
  }
  export interface ILoading {
    reason: 'loading';
  }
  /**
   * The kernel never answered, but it wasn't idle when asked (e.g. it was
   * starting), so that timeout doesn't show whether it reports usage.
   */
  export interface IChecking {
    reason: 'checking';
  }
  /**
   * A reason this version of the extension doesn't know about.
   */
  export interface IOther {
    reason: 'other';
    detail: string;
  }

  /**
   * Reasons for which no more requests are sent to the kernel.
   */
  export type Unavailable = INotSupported | INoReply;
}

type NoUsageReason =
  | NoUsageReason.Unavailable
  | NoUsageReason.ITimeout
  | NoUsageReason.IRequestFailed
  | NoUsageReason.INoKernelWidget
  | NoUsageReason.INoKernel
  | NoUsageReason.ILoading
  | NoUsageReason.IChecking
  | NoUsageReason.IOther;

const isUnavailable = (
  reason: NoUsageReason | undefined
): reason is NoUsageReason.Unavailable =>
  reason?.reason === 'not_supported' || reason?.reason === 'no_reply';

/**
 * Placeholder for a value the kernel didn't report. A missing value is never
 * shown as `0`, so that it can't be mistaken for a measurement.
 */
const NotAvailable = (props: { trans: TranslationBundle }) => (
  <span className={NOT_AVAILABLE_CLASS}>{props.trans.__('Not available')}</span>
);

const Bytes = (props: { value: unknown; trans: TranslationBundle }) =>
  isNumber(props.value) ? (
    <>{formatForDisplay(props.value)}</>
  ) : (
    <NotAvailable trans={props.trans} />
  );

/**
 * Explains why there is no usage for this kernel at all.
 */
const UnavailableReason = (props: {
  reason: NoUsageReason.Unavailable;
  kernelName: string | undefined;
  isIPyKernel: boolean | undefined;
  trans: TranslationBundle;
}) => {
  const { reason, kernelName, isIPyKernel, trans } = props;
  const kernel = kernelName ? (
    <div className="jp-KernelUsage-separator">
      {trans.__('Kernel:')} {kernelName}
    </div>
  ) : null;

  if (reason.reason === 'not_supported') {
    // The server decided this from its own environment and never asked the
    // kernel, so the message is about the server, whatever the kernel is.
    // Only mention IPyKernel when the kernel is IPyKernel.
    return (
      <>
        <div className="jp-KernelUsage-separator">
          {trans.__("The Jupyter server doesn't request kernel usage.")}
        </div>
        {kernel}
        {isIPyKernel ? (
          <>
            <div className="jp-KernelUsage-separator">
              {trans.__(
                "It needs IPyKernel %1 or newer in the Jupyter server's environment.",
                MIN_IPYKERNEL_VERSION
              )}
            </div>
            <div className="jp-KernelUsage-separator">
              {reason.kernel_version
                ? trans.__(
                    "IPyKernel version in the Jupyter server's environment: %1",
                    reason.kernel_version
                  )
                : trans.__(
                    "No IPyKernel found in the Jupyter server's environment."
                  )}
            </div>
          </>
        ) : null}
      </>
    );
  }

  return (
    <>
      <div className="jp-KernelUsage-separator">
        {trans.__("This kernel doesn't report resource usage.")}
      </div>
      {kernel}
      {/* Only mention IPyKernel when the kernel is IPyKernel. */}
      {isIPyKernel ? (
        <div className="jp-KernelUsage-separator">
          {trans.__(
            "Resource usage needs IPyKernel %1 or newer in the kernel's environment.",
            MIN_IPYKERNEL_VERSION
          )}
        </div>
      ) : null}
    </>
  );
};

/**
 * The values of the last usage reply. Values the kernel didn't send are shown
 * as "Not available".
 */
const UsageDetails = (props: {
  usage: Usage;
  isIPyKernel: boolean | undefined;
  trans: TranslationBundle;
}) => {
  const { usage, isIPyKernel, trans } = props;
  const na = <NotAvailable trans={trans} />;
  const memory = usage.host_virtual_memory;
  const hasMemory = typeof memory === 'object' && memory !== null;
  const missingKernelMetrics =
    !isNumber(usage.kernel_cpu) && !isNumber(usage.kernel_memory);

  return (
    <>
      <div className="jp-KernelUsage-separator">
        {trans.__('Kernel Host:')} {usage.hostname ?? na}
      </div>
      <div className="jp-KernelUsage-separator">
        {trans.__('Timestamp:')} {usage.timestamp.toLocaleString()}
      </div>
      <div className="jp-KernelUsage-separator">
        {trans.__('Process ID:')} {isNumber(usage.pid) ? usage.pid : na}
      </div>
      <div className="jp-KernelUsage-separator">
        {trans.__('CPU:')} {isNumber(usage.kernel_cpu) ? usage.kernel_cpu : na}
      </div>
      <div className="jp-KernelUsage-separator">
        {trans.__('Memory:')}{' '}
        <Bytes value={usage.kernel_memory} trans={trans} />
      </div>
      {missingKernelMetrics ? (
        <div className="jp-KernelUsage-separator">
          {isIPyKernel
            ? trans.__(
                "The kernel didn't report CPU and memory. For IPyKernel this usually means psutil isn't installed in the kernel's environment."
              )
            : trans.__("The kernel didn't report CPU and memory.")}
        </div>
      ) : null}
      <hr className="jp-KernelUsage-section-separator"></hr>
      {usage.host_usage_flag ? (
        <>
          <h4 className="jp-KernelUsage-section-separator">
            {trans.__('Host CPU')}
          </h4>
          <div className="jp-KernelUsage-separator">
            {!isNumber(usage.host_cpu_percent) ? (
              // IPyKernel leaves the value out whenever psutil reads 0.0, which
              // it always does on its first reading after the kernel starts.
              // With psutil working, host memory is there.
              isIPyKernel && hasMemory ? (
                <span className={NOT_AVAILABLE_CLASS}>
                  {trans.__(
                    'Not available: IPyKernel leaves it out when it reads 0%, as on its first reading.'
                  )}
                </span>
              ) : (
                na
              )
            ) : isNumber(usage.cpu_count) ? (
              trans._n(
                '%2%% used on %1 CPU',
                '%2%% used on %1 CPUs',
                usage.cpu_count,
                usage.host_cpu_percent.toFixed(1)
              )
            ) : (
              trans.__('%1%% used', usage.host_cpu_percent.toFixed(1))
            )}
          </div>
          <h4 className="jp-KernelUsage-section-separator">
            {trans.__('Host Virtual Memory')}
          </h4>
          {hasMemory ? (
            <>
              <div className="jp-KernelUsage-separator">
                {trans.__('Active:')}{' '}
                <Bytes value={memory.active} trans={trans} />
              </div>
              <div className="jp-KernelUsage-separator">
                {trans.__('Available:')}{' '}
                <Bytes value={memory.available} trans={trans} />
              </div>
              <div className="jp-KernelUsage-separator">
                {trans.__('Free:')} <Bytes value={memory.free} trans={trans} />
              </div>
              <div className="jp-KernelUsage-separator">
                {trans.__('Inactive:')}{' '}
                <Bytes value={memory.inactive} trans={trans} />
              </div>
              <div className="jp-KernelUsage-separator">
                {trans.__('Percent used:')}{' '}
                {isNumber(memory.percent)
                  ? `${memory.percent.toFixed(1)}%`
                  : na}
              </div>
              <div className="jp-KernelUsage-separator">
                {trans.__('Total:')}{' '}
                <Bytes value={memory.total} trans={trans} />
              </div>
              <div className="jp-KernelUsage-separator">
                {trans.__('Wired:')}{' '}
                <Bytes value={memory.wired} trans={trans} />
              </div>
            </>
          ) : (
            <div className="jp-KernelUsage-separator">{na}</div>
          )}
        </>
      ) : null}
    </>
  );
};

/**
 * The memory limit reported by `/api/metrics/v1` and the memory it is
 * compared with: the Jupyter server and all its children, so every kernel.
 */
type MemoryLimit = {
  limit: number;
  used: number;
};

const memoryLimitOf = (model: ResourceUsage.Model): MemoryLimit | null => {
  if (!model.memoryAvailable || model.memoryLimit === null) {
    return null;
  }
  // The model gives both values in the units of the memory used.
  const unit = MEMORY_UNIT_LIMITS[model.memUnits];
  return { limit: model.memoryLimit * unit, used: model.currentMemory * unit };
};

/**
 * Format how long a cell has been running, e.g. "18 s", "2 min 5 s".
 *
 * JupyterLab has no duration formatter to reuse. `Time.formatHuman` from
 * `@jupyterlab/coreutils` says how long ago a moment was ("2 minutes ago"):
 * past a minute it keeps only the largest whole unit, so the time would look
 * frozen for a minute at a time, and "ago" doesn't describe a running cell.
 */
const formatDuration = (ms: number, trans: TranslationBundle): string => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) {
    return trans.__('%1 s', seconds);
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return trans.__('%1 min %2 s', minutes, seconds % 60);
  }
  return trans.__('%1 h %2 min', Math.floor(minutes / 60), minutes % 60);
};

/**
 * The cell the kernel is running for the current notebook or console, with
 * the kernel memory sampled by the panel's regular requests since it started.
 */
const RunningNow = (props: {
  cell: IRunningCell;
  usage: Usage | undefined;
  memoryLimit: MemoryLimit | null;
  onInterrupt: () => void;
  trans: TranslationBundle;
}) => {
  const { cell, usage, memoryLimit, onInterrupt, trans } = props;
  const { first, firstAt, peak, latest } = cell.memory;
  const start = cell.start.getTime();
  const firstLine =
    cell.code.split('\n').find((line) => line.trim() !== '') ?? '';

  const labelled = (label: string, bytes: number) => (
    <span>
      <span className={`${RUNNING_CLASS}-label`}>{label}</span>{' '}
      <span className={`${RUNNING_CLASS}-value`}>
        {formatForDisplay(bytes)}
      </span>
    </span>
  );

  let memory: React.ReactNode;
  if (latest !== null && first !== null && peak !== null) {
    memory = (
      <>
        <div className={`${RUNNING_CLASS}-row`}>
          {labelled(trans.__('Now:'), latest)}
          {labelled(trans.__('Peak so far:'), peak)}
        </div>
        <div className={`${RUNNING_CLASS}-row`}>
          {labelled(
            firstAt !== null && firstAt - start > FIRST_SAMPLE_MAX_DELAY
              ? trans.__(
                  'First sample, %1 after start:',
                  formatDuration(firstAt - start, trans)
                )
              : trans.__('Started at:'),
            first
          )}
        </div>
      </>
    );
  } else if (usage && !isNumber(usage.kernel_memory)) {
    memory = (
      <div className={`${RUNNING_CLASS}-row`}>
        {trans.__('Memory:')} <NotAvailable trans={trans} />
      </div>
    );
  } else {
    memory = (
      <div className={`${RUNNING_CLASS}-row`}>
        {trans.__('Waiting for the first memory sample…')}
      </div>
    );
  }

  let headroom: React.ReactNode = null;
  if (memoryLimit) {
    const left = memoryLimit.limit - memoryLimit.used;
    headroom = (
      <div
        className={`${RUNNING_CLASS}-headroom`}
        title={trans.__(
          'Memory limit of the server and all its kernels: %1',
          formatForDisplay(memoryLimit.limit)
        )}
      >
        <span aria-hidden="true">⚠ </span>
        {left > 0
          ? trans.__(
              '%1 left before the server memory limit',
              formatForDisplay(left)
            )
          : trans.__(
              '%1 over the server memory limit',
              formatForDisplay(-left)
            )}
      </div>
    );
  }

  return (
    <section className={RUNNING_CLASS} aria-label={trans.__('Running now')}>
      <div className={`${RUNNING_CLASS}-header`}>
        <span className={`${RUNNING_CLASS}-title`}>
          <span aria-hidden="true">▷ </span>
          {trans.__(
            'Running now · %1',
            formatDuration(Date.now() - start, trans)
          )}
        </span>
        {cell.executionCount !== null ? (
          <span className={`${RUNNING_CLASS}-count`}>
            [{cell.executionCount}]
          </span>
        ) : null}
      </div>
      <code className={`${RUNNING_CLASS}-code`} title={firstLine}>
        {firstLine}
      </code>
      {memory}
      {headroom}
      <div className={`${RUNNING_CLASS}-note`}>
        {trans.__(
          'Kernel-wide memory, sampled every %1 s while this panel is open. Peak and start are the highest and first samples.',
          POLL_INTERVAL_SEC
        )}
      </div>
      <button
        type="button"
        className={`${RUNNING_CLASS}-interrupt`}
        onClick={onInterrupt}
      >
        {trans.__('Interrupt')}
      </button>
    </section>
  );
};

/**
 * Shows a message instead of an empty panel when rendering fails.
 * The error is cleared when `resetKey` changes, e.g. on the next reply.
 */
class UsageErrorBoundary extends React.Component<
  {
    resetKey: string;
    trans: TranslationBundle;
    children?: React.ReactNode;
  },
  { hasError: boolean }
> {
  state = { hasError: false };

  // React calls these three methods itself; nothing in our code calls them.
  // - getDerivedStateFromError: right after a child throws while rendering.
  //   Setting `hasError` makes `render` show the message instead.
  // - componentDidCatch: with the error, so it is logged for developers.
  // - componentDidUpdate: on every re-render. When `resetKey` changes, clear
  //   the error and try to render the children again.
  // React only supports error boundaries as class components.

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  componentDidCatch(error: unknown): void {
    console.error('Kernel usage could not be displayed.', error);
  }

  componentDidUpdate(prevProps: { resetKey: string }): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false });
    }
  }

  render(): React.ReactNode {
    if (this.state.hasError) {
      return (
        <div className="jp-KernelUsage-separator">
          {this.props.trans.__('Kernel usage could not be displayed.')}
        </div>
      );
    }
    return this.props.children;
  }
}

const KernelUsage = (props: {
  tracker: KernelWidgetTracker;
  runningCells: RunningCellTracker;
  getMetrics: () => Promise<ResourceUsage.Model>;
  panel: KernelUsagePanel;
  trans: TranslationBundle;
  serverSettings?: ServerConnection.ISettings;
}) => {
  const { panel, serverSettings, trans } = props;
  const [kernelId, setKernelId] = useState<string>();
  const [path, setPath] = useState<string>();
  const [kernelName, setKernelName] = useState<string>();
  const [isIPyKernel, setIsIPyKernel] = useState<boolean>();
  const [kernelStatus, setKernelStatus] = useState<Kernel.Status>('unknown');
  const [restarting, setRestarting] = useState(false);
  const [usage, setUsage] = useState<Usage | undefined>();
  const [runningCell, setRunningCell] = useState<IRunningCell | null>(null);
  const [memoryLimit, setMemoryLimit] = useState<MemoryLimit | null>(null);
  const [blankStateReason, setReason] = useState<NoUsageReason | undefined>({
    reason: 'loading',
  });
  // Only used to re-render the age of stale values and the time a cell has
  // been running every second.
  const [, setTick] = useState(0);

  const kernelIdRef = useRef<string | undefined>();
  const contextRef = useRef<ISessionContext | null>(null);
  const kernelStatusRef = useRef<Kernel.Status>('unknown');
  const restartingRef = useRef(false);
  // Requests are numbered, so that a reply or timeout that arrives late never
  // replaces the answer to a newer request.
  const lastRequestRef = useRef(0);
  const lastAppliedRef = useRef(new Map<string, number>());
  // At most one request per kernel at a time: the server waits up to 10 s
  // for the kernel, longer than the polling interval.
  const inFlightRef = useRef(new Map<string, number>());
  // Kernels that don't report usage. No more requests are sent to them.
  const unavailableRef = useRef(new Map<string, NoUsageReason.Unavailable>());
  // Kernels that answered at least once. Kept when a kernel restarts: it is
  // the same kernel, so a timeout after the restart means it is busy.
  const repliedRef = useRef(new Set<string>());

  // The last answer had no values, so the ones shown are from an older answer.
  const isStale =
    usage !== undefined &&
    (blankStateReason?.reason === 'timeout' ||
      blankStateReason?.reason === 'request_failed' ||
      blankStateReason?.reason === 'other');

  // The card is shown only in the view with usage values, not while the
  // kernel restarts or is stopped, or when it doesn't report usage.
  const showCard =
    runningCell !== null &&
    kernelId !== undefined &&
    !restarting &&
    !STOPPED_STATUSES.has(kernelStatus) &&
    !isUnavailable(blankStateReason);

  // Re-render every second while a value that depends on the current time is
  // shown, and stop otherwise (`null`):
  // - stale values: their age, "Last values updated 12 seconds ago";
  // - the card: the cell's elapsed time, "Running now · 18 s".
  // Both are computed from `Date.now()` when rendering. Without this, they
  // would only change on the next usage reply, every 5 s or later.
  useInterval(
    () => {
      setTick((tick) => tick + 1);
    },
    isStale || showCard ? 1000 : null
  );

  /**
   * Ask only when the panel is open, the kernel can report usage and it isn't
   * restarting, stopping or dead. `requestUsage` also skips the kernel if its
   * previous request is still waiting.
   */
  const canAsk = (kid: string) =>
    panel.isVisible &&
    !unavailableRef.current.has(kid) &&
    !restartingRef.current &&
    !STOPPED_STATUSES.has(kernelStatusRef.current);

  useInterval(() => {
    const kid = kernelIdRef.current;
    if (kid && canAsk(kid)) {
      requestUsage(kid);
    }
  }, POLL_INTERVAL_SEC * 1000);

  const applyReply = (
    kid: string,
    requestId: number,
    statusWhenSent: Kernel.Status,
    sentAt: number,
    data: any
  ) => {
    if (kid !== kernelIdRef.current) {
      // The reply is for a kernel that is no longer shown.
      return;
    }
    if (requestId <= (lastAppliedRef.current.get(kid) ?? 0)) {
      // A newer reply was already shown, or the kernel restarted since.
      return;
    }
    if (
      restartingRef.current ||
      STOPPED_STATUSES.has(kernelStatusRef.current)
    ) {
      return;
    }
    lastAppliedRef.current.set(kid, requestId);

    const content = data?.content;
    if (typeof content !== 'object' || content === null) {
      setReason({ reason: 'request_failed' });
      return;
    }

    switch (content.reason) {
      case undefined:
        break;
      case 'not_supported': {
        const reason: NoUsageReason.INotSupported = {
          reason: 'not_supported',
          kernel_version: content.kernel_version ?? null,
        };
        unavailableRef.current.set(kid, reason);
        setUsage(undefined);
        setReason(reason);
        return;
      }
      case 'timeout':
      case 'request_failed':
        if (content.reason === 'timeout' && !repliedRef.current.has(kid)) {
          if (statusWhenSent === 'idle' && kernelStatusRef.current === 'idle') {
            // An idle kernel answers within the timeout if it handles
            // `usage_request`. One that never answered doesn't.
            const reason: NoUsageReason.INoReply = { reason: 'no_reply' };
            unavailableRef.current.set(kid, reason);
            setReason(reason);
            return;
          }
          // It wasn't idle when asked, so this proves nothing: ask again at
          // the next poll.
          setReason({ reason: 'checking' });
          return;
        }
        // Keep the last values: they are shown as stale, with their age.
        setReason(
          content.reason === 'timeout'
            ? { reason: 'timeout' }
            : { reason: 'request_failed' }
        );
        return;
      default:
        setReason({ reason: 'other', detail: String(content.reason) });
        return;
    }

    repliedRef.current.add(kid);
    if (isNumber(content.kernel_memory)) {
      // Only requests sent after a cell started measure it.
      for (const cell of props.runningCells.runningCells(kid)) {
        if (sentAt >= cell.start.getTime()) {
          addMemorySample(cell, content.kernel_memory, sentAt);
        }
      }
    }
    setUsage({ ...content, timestamp: new Date(), kernel_id: kid });
    setReason(undefined);
  };

  const requestUsage = (kid: string) => {
    if (inFlightRef.current.has(kid)) {
      return;
    }
    const requestId = ++lastRequestRef.current;
    const statusWhenSent = kernelStatusRef.current;
    const sentAt = Date.now();
    inFlightRef.current.set(kid, requestId);
    const done = () => {
      if (inFlightRef.current.get(kid) === requestId) {
        inFlightRef.current.delete(kid);
      }
    };
    requestAPI<any>(`get_usage/${kid}`, {}, serverSettings).then(
      (data) => {
        done();
        applyReply(kid, requestId, statusWhenSent, sentAt, data);
      },
      (error) => {
        done();
        console.warn(`Kernel usage request failed for ${kid}.`, error);
        applyReply(kid, requestId, statusWhenSent, sentAt, {
          content: { reason: 'request_failed' },
        });
      }
    );
  };

  /**
   * Forget the requests and the guess about the previous process of a
   * (re)starting kernel.
   */
  const resetKernel = (kid: string) => {
    inFlightRef.current.delete(kid);
    // Replies to requests sent before now belong to the previous process.
    lastAppliedRef.current.set(kid, lastRequestRef.current);
    // "No reply" was a guess, so give the new process a chance.
    if (unavailableRef.current.get(kid)?.reason === 'no_reply') {
      unavailableRef.current.delete(kid);
    }
  };

  const updateRunningCell = () => {
    setRunningCell(
      props.runningCells.runningCell(contextRef.current?.session?.kernel)
    );
  };

  const interrupt = () => {
    void contextRef.current?.session?.kernel?.interrupt();
  };

  const showKernel = (
    context: ISessionContext,
    kernel: Kernel.IKernelConnection | null | undefined
  ) => {
    updateRunningCell();
    const kid = kernel?.id;
    setPath(context.session?.model.path);
    setKernelName(context.kernelDisplayName);
    if (kid && kid === kernelIdRef.current) {
      // Another widget with the same kernel, e.g. a notebook and its console:
      // keep the values and the state of the kernel.
      return;
    }
    kernelIdRef.current = kid;
    setKernelId(kid);
    setIsIPyKernel(undefined);
    // Never show the values of another kernel.
    setUsage(undefined);
    const status = kernel?.status ?? 'unknown';
    kernelStatusRef.current = status;
    setKernelStatus(status);
    restartingRef.current = RESTARTING_STATUSES.has(status);
    setRestarting(restartingRef.current);

    if (!kernel || !kid) {
      setReason({ reason: 'no_kernel' });
      return;
    }

    const unavailable = unavailableRef.current.get(kid);
    if (unavailable) {
      setReason(unavailable);
    } else {
      setReason({ reason: 'loading' });
      if (!restartingRef.current && !STOPPED_STATUSES.has(status)) {
        requestUsage(kid);
      }
    }

    kernel.info
      .then((info) => {
        if (kernelIdRef.current === kid) {
          setIsIPyKernel(info.implementation === 'ipython');
        }
      })
      .catch(() => undefined);
  };

  const finishRestart = (kid: string) => {
    restartingRef.current = false;
    setRestarting(false);
    // Ask right away instead of at the next poll.
    const unavailable = unavailableRef.current.get(kid);
    if (unavailable) {
      setReason(unavailable);
    } else {
      setReason({ reason: 'loading' });
      requestUsage(kid);
    }
  };

  const updateStatus = (context: ISessionContext, status: Kernel.Status) => {
    kernelStatusRef.current = status;
    setKernelStatus(status);
    setKernelName(context.kernelDisplayName);
    const kid = kernelIdRef.current;
    if (!kid) {
      return;
    }
    if (RESTARTING_STATUSES.has(status)) {
      setUsage(undefined);
      resetKernel(kid);
      // A kernel that doesn't report usage keeps saying so.
      if (!unavailableRef.current.has(kid)) {
        restartingRef.current = true;
        setRestarting(true);
      }
    } else if (STOPPED_STATUSES.has(status)) {
      setUsage(undefined);
      resetKernel(kid);
    } else if (restartingRef.current && AFTER_RESTART_STATUSES.has(status)) {
      finishRestart(kid);
    }
  };

  useEffect(() => {
    // `undefined` until the first call, so that starting without a notebook
    // or console also shows its message.
    let current: ISessionContext | null | undefined = undefined;

    const onKernelChanged = (
      context: ISessionContext,
      args: IChangedArgs<
        Kernel.IKernelConnection | null,
        Kernel.IKernelConnection | null,
        'kernel'
      >
    ) => {
      const kernel = args.newValue;
      if (kernel && kernel.id === kernelIdRef.current) {
        // JupyterLab signals a change to the same kernel when it has finished
        // a restart, whether it worked or not. If the restart failed, the
        // status can still be `restarting`, and nothing else would end it.
        // Keep the values of the restarted kernel: only end the restart, if a
        // status hasn't ended it already.
        if (restartingRef.current) {
          kernelStatusRef.current = kernel.status;
          setKernelStatus(kernel.status);
          if (STOPPED_STATUSES.has(kernel.status)) {
            // The restart failed.
            restartingRef.current = false;
            setRestarting(false);
          } else {
            finishRestart(kernel.id);
          }
        }
        return;
      }
      showKernel(context, kernel);
    };
    const onStatusChanged = (
      context: ISessionContext,
      status: Kernel.Status
    ) => {
      updateStatus(context, status);
    };

    const onCurrentChanged = (
      _: KernelWidgetTracker,
      widget: IWidgetWithSession | null
    ) => {
      const context = widget?.sessionContext ?? null;
      if (context === current) {
        return;
      }
      if (current) {
        current.kernelChanged.disconnect(onKernelChanged);
        current.statusChanged.disconnect(onStatusChanged);
      }
      current = context;
      contextRef.current = context;
      if (!context) {
        setRunningCell(null);
        kernelIdRef.current = undefined;
        setKernelId(undefined);
        setUsage(undefined);
        setReason({ reason: 'no_kernel_widget' });
        return;
      }
      context.kernelChanged.connect(onKernelChanged);
      context.statusChanged.connect(onStatusChanged);
      showKernel(context, context.session?.kernel);
    };

    props.tracker.currentChanged.connect(onCurrentChanged);
    props.runningCells.changed.connect(updateRunningCell);
    onCurrentChanged(props.tracker, props.tracker.currentWidget);
    return () => {
      props.tracker.currentChanged.disconnect(onCurrentChanged);
      props.runningCells.changed.disconnect(updateRunningCell);
      if (current) {
        current.kernelChanged.disconnect(onKernelChanged);
        current.statusChanged.disconnect(onStatusChanged);
      }
    };
  }, [props.tracker]);

  // Keep the memory limit used for the card's headroom up to date while the
  // card is shown. It comes from the same metrics model as the status bar
  // item (`/api/metrics/v1`, every 5 s by default), so both share one poll.
  // The model is only asked for once a card is shown: it starts that poll if
  // the status bar item is disabled. It is a promise because it loads
  // settings and asks once before it is ready.
  useEffect(() => {
    if (!showCard) {
      return;
    }
    let model: ResourceUsage.Model | null = null;
    // Set on cleanup: the promise can resolve after it, and then must not
    // connect a signal that nothing would disconnect.
    let disposed = false;
    const onMetrics = () => {
      if (model) {
        setMemoryLimit(memoryLimitOf(model));
      }
    };
    props
      .getMetrics()
      .then((m) => {
        if (disposed) {
          return;
        }
        model = m;
        model.stateChanged.connect(onMetrics);
        // Read the current values now instead of waiting for the next update.
        onMetrics();
      })
      .catch((error) => {
        // Without a limit the card shows no headroom.
        console.warn('The memory limit could not be read.', error);
      });
    return () => {
      disposed = true;
      model?.stateChanged.disconnect(onMetrics);
    };
  }, [showCard, props.getMetrics]);

  if (!kernelId) {
    return (
      <>
        <h3 className="jp-KernelUsage-section-separator">
          {trans.__('Kernel usage not available')}
        </h3>
        <div className="jp-KernelUsage-section-separator">
          {blankStateReason?.reason === 'no_kernel_widget'
            ? trans.__(
                'Switch to a notebook or console to see kernel usage details.'
              )
            : trans.__('No active kernel found.')}
        </div>
      </>
    );
  }

  const kernelInfo = (
    <>
      <div className="jp-KernelUsage-separator">
        {trans.__('Notebook:')} {path}
      </div>
      <div className="jp-KernelUsage-separator">
        {trans.__('Kernel ID:')} {kernelId}
      </div>
    </>
  );

  if (restarting || STOPPED_STATUSES.has(kernelStatus)) {
    const message = restarting
      ? trans.__('Kernel restarting…')
      : trans.__('The kernel is not running.');
    return (
      <>
        <h3 className="jp-KernelUsage-section-separator">
          {trans.__('Kernel usage')}
        </h3>
        <strong>{message}</strong>
        {kernelInfo}
      </>
    );
  }

  if (isUnavailable(blankStateReason)) {
    return (
      <>
        <h3 className="jp-KernelUsage-section-separator">
          {trans.__('Kernel usage not available')}
        </h3>
        <UnavailableReason
          reason={blankStateReason}
          kernelName={kernelName}
          isIPyKernel={isIPyKernel}
          trans={trans}
        />
        {kernelInfo}
      </>
    );
  }

  let status: React.ReactNode = null;
  if (usage && blankStateReason?.reason === 'timeout') {
    status = trans.__(
      "The kernel didn't answer in time, it may be busy. Last values updated %1.",
      Time.formatHuman(usage.timestamp)
    );
  } else if (usage && blankStateReason?.reason === 'request_failed') {
    status = trans.__(
      "Couldn't get kernel usage from the server. Last values updated %1.",
      Time.formatHuman(usage.timestamp)
    );
  } else if (blankStateReason?.reason === 'timeout') {
    status = trans.__("The kernel didn't answer in time, it may be busy.");
  } else if (blankStateReason?.reason === 'request_failed') {
    status = trans.__("Couldn't get kernel usage from the server.");
  } else if (usage && blankStateReason?.reason === 'other') {
    status = trans.__(
      'No kernel usage in the last answer (reason: %1). Last values updated %2.',
      blankStateReason.detail,
      Time.formatHuman(usage.timestamp)
    );
  } else if (blankStateReason?.reason === 'other') {
    status = trans.__(
      'No kernel usage in the last answer (reason: %1).',
      blankStateReason.detail
    );
  }

  return (
    <>
      <h3 className="jp-KernelUsage-section-separator">
        {trans.__('Kernel usage')}
      </h3>
      {status ? <strong>{status}</strong> : null}
      {kernelInfo}
      {showCard && runningCell ? (
        <RunningNow
          cell={runningCell}
          usage={usage}
          memoryLimit={memoryLimit}
          onInterrupt={interrupt}
          trans={trans}
        />
      ) : null}
      <div className={isStale ? TIMEOUT_CLASS : ''}>
        {usage ? (
          <UsageErrorBoundary
            resetKey={`${kernelId}-${usage.timestamp.getTime()}`}
            trans={trans}
          >
            <UsageDetails
              usage={usage}
              isIPyKernel={isIPyKernel}
              trans={trans}
            />
          </UsageErrorBoundary>
        ) : blankStateReason?.reason === 'loading' ? (
          <div className="jp-KernelUsage-separator">{trans.__('Loading…')}</div>
        ) : blankStateReason?.reason === 'checking' ? (
          <div className="jp-KernelUsage-separator">
            {trans.__('Checking whether this kernel reports usage…')}
          </div>
        ) : null}
      </div>
    </>
  );
};

export class KernelUsageWidget extends ReactWidget {
  private _tracker: KernelWidgetTracker;
  private _runningCells: RunningCellTracker;
  private _getMetrics: () => Promise<ResourceUsage.Model>;
  private _panel: KernelUsagePanel;
  private _trans: TranslationBundle;
  constructor(props: {
    tracker: KernelWidgetTracker;
    runningCells: RunningCellTracker;
    getMetrics: () => Promise<ResourceUsage.Model>;
    panel: KernelUsagePanel;
    trans: TranslationBundle;
    serverSettings?: ServerConnection.ISettings;
  }) {
    super();
    this._tracker = props.tracker;
    this._runningCells = props.runningCells;
    this._getMetrics = props.getMetrics;
    this._panel = props.panel;
    this._trans = props.trans;
    this._serverSettings = props.serverSettings;
    this.addClass(KERNEL_USAGE_CLASS);
    this._tracker.currentChanged.connect(this._onCurrentChanged, this);
  }

  dispose(): void {
    if (this.isDisposed) {
      return;
    }
    this._tracker.currentChanged.disconnect(this._onCurrentChanged, this);
    super.dispose();
  }

  protected render(): React.ReactElement<any> {
    return (
      <UsageErrorBoundary
        resetKey={String(this._resetCount)}
        trans={this._trans}
      >
        <KernelUsage
          tracker={this._tracker}
          runningCells={this._runningCells}
          getMetrics={this._getMetrics}
          panel={this._panel}
          trans={this._trans}
          serverSettings={this._serverSettings}
        />
      </UsageErrorBoundary>
    );
  }

  /**
   * If the panel failed to render, try again when the user switches to another
   * notebook or console, instead of staying broken until the page is reloaded.
   * Without an error, this only re-renders the panel with the same props.
   */
  private _onCurrentChanged(): void {
    this._resetCount++;
    this.update();
  }

  private _serverSettings: ServerConnection.ISettings | undefined;
  private _resetCount = 0;
}
