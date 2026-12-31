import React, { useRef, useState, useEffect } from 'react';
import { ReactWidget, ISessionContext } from '@jupyterlab/apputils';
import { IChangedArgs } from '@jupyterlab/coreutils';
import { Kernel } from '@jupyterlab/services';
import type { ServerConnection } from '@jupyterlab/services';
import { TranslationBundle } from '@jupyterlab/translation';
import { requestAPI } from './handler';
import { KernelUsagePanel } from './panel';
import useInterval from './useInterval';
import { formatForDisplay, isNumber } from './format';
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
 * The oldest IPyKernel version that answers `usage_request`
 * (the same version the server checks for).
 */
const MIN_IPYKERNEL_VERSION = '6.9.0';

const KERNEL_USAGE_CLASS = 'jp-KernelUsage-content';
const TIMEOUT_CLASS = 'jp-KernelUsage-timedOut';
const NOT_AVAILABLE_CLASS = 'jp-KernelUsage-notAvailable';

/**
 * Statuses of a restarting kernel. The values of the previous process are
 * cleared, and the panel shows that the kernel is restarting until the restart
 * is over: when the status changes, when the connection to the kernel is back,
 * or when the new process answers.
 *
 * The status alone isn't enough: JupyterLab may get no status message from the
 * new process until it does something, so the status can stay `restarting`
 * for a kernel that is already up. That's why requests are still sent while
 * restarting. Timeouts are ignored then, and answers from the previous
 * process are dropped.
 */
const RESTARTING_STATUSES: ReadonlySet<Kernel.Status> = new Set<Kernel.Status>([
  'restarting',
  'autorestarting',
]);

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

const formatAge = (ms: number, trans: TranslationBundle): string => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) {
    return trans.__('updated %1 s ago', seconds);
  }
  return trans.__('updated %1 min ago', Math.floor(seconds / 60));
};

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

  // Only mention IPyKernel when the kernel is IPyKernel.
  let hint: React.ReactNode = null;
  if (isIPyKernel && reason.reason === 'no_reply') {
    hint = (
      <div className="jp-KernelUsage-separator">
        {trans.__(
          "Resource usage needs IPyKernel %1 or newer in the kernel's environment.",
          MIN_IPYKERNEL_VERSION
        )}
      </div>
    );
  } else if (isIPyKernel && reason.reason === 'not_supported') {
    hint = (
      <>
        <div className="jp-KernelUsage-separator">
          {trans.__(
            "Resource usage needs IPyKernel %1 or newer, both in the kernel's environment and in the Jupyter server's environment.",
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
    );
  }

  return (
    <>
      <div className="jp-KernelUsage-separator">
        {trans.__("This kernel doesn't report resource usage.")}
      </div>
      {kernel}
      {hint}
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
            {!isNumber(usage.host_cpu_percent)
              ? na
              : isNumber(usage.cpu_count)
              ? trans._n(
                  '%2%% used on %1 CPU',
                  '%2%% used on %1 CPUs',
                  usage.cpu_count,
                  usage.host_cpu_percent.toFixed(1)
                )
              : trans.__('%1%% used', usage.host_cpu_percent.toFixed(1))}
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
  const [blankStateReason, setReason] = useState<NoUsageReason | undefined>({
    reason: 'loading',
  });
  // Only used to re-render the age of stale values every second.
  const [, setTick] = useState(0);

  const kernelIdRef = useRef<string | undefined>();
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
  // Kernels that answered at least once since they (re)started.
  const repliedRef = useRef(new Set<string>());

  const isStale =
    usage !== undefined &&
    (blankStateReason?.reason === 'timeout' ||
      blankStateReason?.reason === 'request_failed');

  useInterval(
    () => {
      setTick((tick) => tick + 1);
    },
    isStale ? 1000 : null
  );

  useInterval(() => {
    const kid = kernelIdRef.current;
    // Ask only when there is a kernel, the panel is open, the kernel can
    // report usage and it isn't stopping or dead. Requests are still sent
    // while it restarts: the first answer ends the restart. `requestUsage`
    // also skips the kernel if its previous request is still waiting.
    if (
      kid &&
      panel.isVisible &&
      !unavailableRef.current.has(kid) &&
      !STOPPED_STATUSES.has(kernelStatusRef.current)
    ) {
      requestUsage(kid);
    }
  }, POLL_INTERVAL_SEC * 1000);

  const applyReply = (
    kid: string,
    requestId: number,
    statusWhenSent: Kernel.Status,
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
    if (STOPPED_STATUSES.has(kernelStatusRef.current)) {
      return;
    }
    lastAppliedRef.current.set(kid, requestId);

    const content = data?.content;
    const failed =
      typeof content !== 'object' ||
      content === null ||
      content.reason === 'timeout' ||
      content.reason === 'request_failed';
    if (restartingRef.current) {
      if (failed) {
        // The new process may not be up yet.
        return;
      }
      // The new process answered: the restart is over.
      restartingRef.current = false;
      setRestarting(false);
    }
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
        if (
          content.reason === 'timeout' &&
          !repliedRef.current.has(kid) &&
          statusWhenSent === 'idle' &&
          kernelStatusRef.current === 'idle'
        ) {
          // An idle kernel answers within the timeout if it handles
          // `usage_request`. One that never answered doesn't.
          const reason: NoUsageReason.INoReply = { reason: 'no_reply' };
          unavailableRef.current.set(kid, reason);
          setReason(reason);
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
    setUsage({ ...content, timestamp: new Date(), kernel_id: kid });
    setReason(undefined);
  };

  const requestUsage = (kid: string) => {
    if (inFlightRef.current.has(kid)) {
      return;
    }
    const requestId = ++lastRequestRef.current;
    const statusWhenSent = kernelStatusRef.current;
    inFlightRef.current.set(kid, requestId);
    requestAPI<any>(`get_usage/${kid}`, {}, serverSettings)
      .then(
        (data) => applyReply(kid, requestId, statusWhenSent, data),
        (error) => {
          console.warn(`Kernel usage request failed for ${kid}.`, error);
          applyReply(kid, requestId, statusWhenSent, {
            content: { reason: 'request_failed' },
          });
        }
      )
      .finally(() => {
        if (inFlightRef.current.get(kid) === requestId) {
          inFlightRef.current.delete(kid);
        }
      });
  };

  /**
   * Forget everything about the previous process of a (re)starting kernel.
   */
  const resetKernel = (kid: string) => {
    repliedRef.current.delete(kid);
    inFlightRef.current.delete(kid);
    // Replies to requests sent before now belong to the previous process.
    lastAppliedRef.current.set(kid, lastRequestRef.current);
    // "No reply" was a guess, so give the new process a chance.
    if (unavailableRef.current.get(kid)?.reason === 'no_reply') {
      unavailableRef.current.delete(kid);
    }
  };

  const showKernel = (
    context: ISessionContext,
    kernel: Kernel.IKernelConnection | null | undefined
  ) => {
    const kid = kernel?.id;
    kernelIdRef.current = kid;
    setKernelId(kid);
    setPath(context.session?.model.path);
    setKernelName(context.kernelDisplayName);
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
      if (!STOPPED_STATUSES.has(status)) {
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
      // A request sent during the restart can wait for the server's full
      // timeout. Drop it (its late answer is ignored) so that we can ask now.
      inFlightRef.current.delete(kid);
      lastAppliedRef.current.set(kid, lastRequestRef.current);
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
    } else if (restartingRef.current) {
      finishRestart(kid);
    }
  };

  const updateConnectionStatus = (status: Kernel.ConnectionStatus) => {
    const kid = kernelIdRef.current;
    // JupyterLab reconnects to the kernel once it has restarted.
    if (kid && status === 'connected' && restartingRef.current) {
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
      showKernel(context, args.newValue);
    };
    const onStatusChanged = (
      context: ISessionContext,
      status: Kernel.Status
    ) => {
      updateStatus(context, status);
    };
    const onConnectionStatusChanged = (
      _: ISessionContext,
      status: Kernel.ConnectionStatus
    ) => {
      updateConnectionStatus(status);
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
        current.connectionStatusChanged.disconnect(onConnectionStatusChanged);
      }
      current = context;
      if (!context) {
        kernelIdRef.current = undefined;
        setKernelId(undefined);
        setUsage(undefined);
        setReason({ reason: 'no_kernel_widget' });
        return;
      }
      context.kernelChanged.connect(onKernelChanged);
      context.statusChanged.connect(onStatusChanged);
      context.connectionStatusChanged.connect(onConnectionStatusChanged);
      showKernel(context, context.session?.kernel);
    };

    props.tracker.currentChanged.connect(onCurrentChanged);
    onCurrentChanged(props.tracker, props.tracker.currentWidget);
    return () => {
      props.tracker.currentChanged.disconnect(onCurrentChanged);
      if (current) {
        current.kernelChanged.disconnect(onKernelChanged);
        current.statusChanged.disconnect(onStatusChanged);
        current.connectionStatusChanged.disconnect(onConnectionStatusChanged);
      }
    };
  }, [props.tracker]);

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
      "The kernel didn't answer in time, it may be busy. Last values %1.",
      formatAge(Date.now() - usage.timestamp.getTime(), trans)
    );
  } else if (usage && blankStateReason?.reason === 'request_failed') {
    status = trans.__(
      "Couldn't get kernel usage from the server. Last values %1.",
      formatAge(Date.now() - usage.timestamp.getTime(), trans)
    );
  } else if (blankStateReason?.reason === 'timeout') {
    status = trans.__("The kernel didn't answer in time, it may be busy.");
  } else if (blankStateReason?.reason === 'request_failed') {
    status = trans.__("Couldn't get kernel usage from the server.");
  } else if (blankStateReason?.reason === 'other') {
    status = trans.__('Reason: %1.', blankStateReason.detail);
  }

  return (
    <>
      <h3 className="jp-KernelUsage-section-separator">
        {trans.__('Kernel usage')}
      </h3>
      {status ? <strong>{status}</strong> : null}
      {kernelInfo}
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
        ) : null}
      </div>
    </>
  );
};

export class KernelUsageWidget extends ReactWidget {
  private _tracker: KernelWidgetTracker;
  private _panel: KernelUsagePanel;
  private _trans: TranslationBundle;
  constructor(props: {
    tracker: KernelWidgetTracker;
    panel: KernelUsagePanel;
    trans: TranslationBundle;
    serverSettings?: ServerConnection.ISettings;
  }) {
    super();
    this._tracker = props.tracker;
    this._panel = props.panel;
    this._trans = props.trans;
    this._serverSettings = props.serverSettings;
    this.addClass(KERNEL_USAGE_CLASS);
  }

  protected render(): React.ReactElement<any> {
    return (
      <UsageErrorBoundary resetKey="" trans={this._trans}>
        <KernelUsage
          tracker={this._tracker}
          panel={this._panel}
          trans={this._trans}
          serverSettings={this._serverSettings}
        />
      </UsageErrorBoundary>
    );
  }

  private _serverSettings: ServerConnection.ISettings | undefined;
}
