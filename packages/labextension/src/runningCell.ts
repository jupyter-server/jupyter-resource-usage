import { ISessionContext } from '@jupyterlab/apputils';
import { IConsoleTracker } from '@jupyterlab/console';
import { IChangedArgs } from '@jupyterlab/coreutils';
import { INotebookTracker } from '@jupyterlab/notebook';
import { Kernel, KernelMessage } from '@jupyterlab/services';
import { ISignal, Signal } from '@lumino/signaling';
import { IWidgetWithSession } from './types';

/**
 * The kernel memory sampled while a cell runs, in bytes. The Kernel Usage
 * panel adds the values of its regular requests, so `null` until the first
 * reply to a request sent after the cell started.
 */
export interface IMemorySamples {
  first: number | null;
  /**
   * When the request of the first sample was sent, in ms since the epoch.
   * Later than the start when the panel was closed or showed another kernel.
   */
  firstAt: number | null;
  peak: number | null;
  latest: number | null;
}

/**
 * A cell that the kernel is running, sent by a notebook or console.
 */
export interface IRunningCell {
  /**
   * The `msg_id` of the `execute_request`.
   */
  readonly id: string;
  /**
   * The code of the cell.
   */
  readonly code: string;
  /**
   * When the kernel started to run it: when its `busy` status arrived.
   */
  readonly start: Date;
  /**
   * The number the kernel gave this execution, from its `execute_input`.
   * `null` until it arrives.
   */
  readonly executionCount: number | null;
  /**
   * The kernel memory sampled since the cell started.
   */
  readonly memory: IMemorySamples;
}

/**
 * Add a kernel memory sample, in bytes, measured by a request sent at
 * `sentAt` (ms since the epoch), to a running cell.
 */
export function addMemorySample(
  cell: IRunningCell,
  bytes: number,
  sentAt: number
): void {
  const { memory } = cell;
  if (memory.first === null) {
    memory.first = bytes;
    memory.firstAt = sentAt;
  }
  memory.peak = Math.max(memory.peak ?? bytes, bytes);
  memory.latest = bytes;
}

/**
 * Statuses after which the kernel won't finish the requests it was sent.
 */
const ENDED_STATUSES: ReadonlySet<Kernel.Status> = new Set<Kernel.Status>([
  'restarting',
  'autorestarting',
  'terminating',
  'dead',
]);

/**
 * The cells that a kernel connection sent and hasn't finished.
 */
class ConnectionCells {
  /**
   * The code of the `execute_request`s the kernel hasn't started yet, by
   * `msg_id`. With "Run All", all of them are sent at once.
   */
  readonly queued = new Map<string, string>();
  /**
   * The one cell the kernel is running for this connection, or `null`.
   */
  running: IRunningCell | null = null;
}

/**
 * Tracks the cell each notebook and console is running.
 *
 * A cell is running from the kernel's `busy` status to its `idle` status for
 * the cell's `execute_request`, not from when it was queued. Only the requests
 * sent by a notebook or console's own kernel connection are tracked, so code
 * run by another client on the same kernel is never taken for one of its
 * cells.
 */
export class RunningCellTracker {
  /**
   * Runs once, when the extension is loaded.
   *
   * `notebookTracker` and `consoleTracker` are JupyterLab's lists of the open
   * notebooks and consoles. The notebooks and consoles already open are
   * watched now. For the ones opened later, a listener is added to
   * `widgetAdded`, which JupyterLab emits each time a notebook or console is
   * opened.
   */
  constructor(options: RunningCellTracker.IOptions) {
    const { notebookTracker, consoleTracker } = options;
    notebookTracker.forEach((widget) => this._watchWidget(widget));
    notebookTracker.widgetAdded.connect((_, widget) =>
      this._watchWidget(widget)
    );
    // Optional: null when JupyterLab's console plugin is not loaded.
    if (consoleTracker) {
      consoleTracker.forEach((widget) => this._watchWidget(widget));
      consoleTracker.widgetAdded.connect((_, widget) =>
        this._watchWidget(widget)
      );
    }
  }

  /**
   * Emits the kernel connection whose running cell changed.
   */
  get changed(): ISignal<this, Kernel.IKernelConnection> {
    return this._changed;
  }

  /**
   * The cell running right now in one notebook or console, or `null` if
   * nothing is running there.
   *
   * Pass the kernel connection of that notebook or console (each one has its
   * own connection to its kernel). The panel uses this to show the card for
   * the notebook or console that is open.
   */
  runningCell(
    kernel: Kernel.IKernelConnection | null | undefined
  ): IRunningCell | null {
    return (kernel && this._connections.get(kernel)?.running) ?? null;
  }

  /**
   * The cells running on one kernel, from every notebook or console that uses
   * it. Usually zero or one, since a kernel runs one cell at a time.
   *
   * Several notebooks or consoles can share a kernel, e.g. a notebook and its
   * console. A memory reading measures the whole kernel, so the panel adds it
   * to each of these cells, whichever notebook or console is open.
   */
  runningCells(kernelId: string): IRunningCell[] {
    const cells: IRunningCell[] = [];
    for (const [kernel, { running }] of this._connections) {
      if (running && kernel.id === kernelId) {
        cells.push(running);
      }
    }
    return cells;
  }

  /**
   * Start watching a notebook or console.
   *
   * Watches its kernel, if it has one, and listens to `kernelChanged` to
   * follow a new kernel, e.g. when the kernel starts or the user picks
   * another one.
   *
   * Several tabs of one notebook ("New View for Notebook") share one session
   * context. The listener is connected only once for all of them: `connect`
   * returns `false` if it is already connected. So it is removed when the
   * session context is closed (its last tab closes), not when one tab closes,
   * which would leave the other tabs without it.
   */
  private _watchWidget(widget: IWidgetWithSession): void {
    const context = widget.sessionContext;
    if (context.kernelChanged.connect(this._onKernelChanged, this)) {
      context.disposed.connect(() => {
        context.kernelChanged.disconnect(this._onKernelChanged, this);
      });
    }
    const kernel = context.session?.kernel;
    if (kernel) {
      this._watchKernel(kernel);
    }
  }

  /**
   * A notebook or console got another kernel connection: stop watching the
   * old one and watch the new one.
   */
  private _onKernelChanged(
    _: ISessionContext,
    args: IChangedArgs<
      Kernel.IKernelConnection | null,
      Kernel.IKernelConnection | null,
      'kernel'
    >
  ): void {
    if (args.oldValue) {
      this._unwatchKernel(args.oldValue);
    }
    if (args.newValue) {
      this._watchKernel(args.newValue);
    }
  }

  /**
   * Start listening to a kernel connection, the link one notebook or console
   * uses to talk to its kernel:
   * - `anyMessage`: every message with the kernel, to see when a cell is
   *   sent, starts and finishes.
   * - `statusChanged`: to clear its cells when the kernel restarts or stops.
   * - `disposed`: to stop listening when the connection is closed.
   */
  private _watchKernel(kernel: Kernel.IKernelConnection): void {
    if (this._connections.has(kernel) || kernel.isDisposed) {
      return;
    }
    this._connections.set(kernel, new ConnectionCells());
    kernel.anyMessage.connect(this._onAnyMessage, this);
    kernel.statusChanged.connect(this._onStatusChanged, this);
    kernel.disposed.connect(this._unwatchKernel, this);
  }

  /**
   * Stop listening to a kernel connection and forget its cells. If a cell was
   * running, `changed` is emitted so that the card is removed.
   */
  private _unwatchKernel(kernel: Kernel.IKernelConnection): void {
    const cells = this._connections.get(kernel);
    if (!cells) {
      return;
    }
    kernel.anyMessage.disconnect(this._onAnyMessage, this);
    kernel.statusChanged.disconnect(this._onStatusChanged, this);
    kernel.disposed.disconnect(this._unwatchKernel, this);
    this._connections.delete(kernel);
    if (cells.running) {
      this._changed.emit(kernel);
    }
  }

  /**
   * Called for every message between a notebook or console and its kernel.
   * Follows each cell from when it is sent, to when the kernel starts it, to
   * when the kernel finishes it, and emits `changed` each time the running
   * cell changes.
   */
  private _onAnyMessage(
    kernel: Kernel.IKernelConnection,
    args: Kernel.IAnyMessageArgs
  ): void {
    const cells = this._connections.get(kernel);
    if (!cells) {
      return;
    }
    const { msg, direction } = args;

    // Sent by the notebook or console: remember each cell it asks the kernel
    // to run. The kernel may not start it yet, e.g. with "Run All".
    if (direction === 'send') {
      if (msg.header.msg_type === 'execute_request') {
        const content =
          msg.content as KernelMessage.IExecuteRequestMsg['content'];
        // Silent requests are not cells, e.g. from other extensions.
        if (!content.silent) {
          cells.queued.set(msg.header.msg_id, content.code);
        }
      }
      return;
    }

    // Received from the kernel. Only the iopub channel is used: it is where
    // the kernel announces its status and each cell's input. `parentId` is
    // the `msg_id` of the request the message is about.
    if (msg.channel !== 'iopub') {
      return;
    }
    const parentId = (msg.parent_header as Partial<KernelMessage.IHeader>)
      ?.msg_id;
    if (!parentId) {
      return;
    }

    if (KernelMessage.isStatusMsg(msg)) {
      const state = msg.content.execution_state;
      if (state === 'busy') {
        // The kernel started a request. If it is one of our cells, it is now
        // the running cell. Other requests, e.g. `kernel_info` or code from
        // another client, are not in `queued` and are skipped.
        const code = cells.queued.get(parentId);
        if (code === undefined) {
          return;
        }
        cells.queued.delete(parentId);
        cells.running = {
          id: parentId,
          code,
          start: new Date(),
          executionCount: null,
          memory: { first: null, firstAt: null, peak: null, latest: null },
        };
        this._changed.emit(kernel);
      } else if (state === 'idle') {
        // The kernel finished a request. If it is the running cell, it is no
        // longer running. Also forget a request whose `busy` was missed.
        cells.queued.delete(parentId);
        if (cells.running?.id === parentId) {
          cells.running = null;
          this._changed.emit(kernel);
        }
      }
    } else if (
      KernelMessage.isExecuteInputMsg(msg) &&
      cells.running?.id === parentId
    ) {
      // The kernel gives the running cell its execution count, e.g. [3].
      cells.running = {
        ...cells.running,
        executionCount: msg.content.execution_count,
      };
      this._changed.emit(kernel);
    }
  }

  /**
   * A restarting or stopped kernel never finishes the requests it was sent.
   */
  private _onStatusChanged(
    kernel: Kernel.IKernelConnection,
    status: Kernel.Status
  ): void {
    const cells = this._connections.get(kernel);
    if (!cells || !ENDED_STATUSES.has(status)) {
      return;
    }
    cells.queued.clear();
    if (cells.running) {
      cells.running = null;
      this._changed.emit(kernel);
    }
  }

  private _changed = new Signal<this, Kernel.IKernelConnection>(this);
  private _connections = new Map<Kernel.IKernelConnection, ConnectionCells>();
}

/**
 * Namespace for the running cell tracker.
 */
export namespace RunningCellTracker {
  export interface IOptions {
    notebookTracker: INotebookTracker;
    consoleTracker: IConsoleTracker | null;
  }
}
