import { Message } from '@lumino/messaging';
import type { ServerConnection } from '@jupyterlab/services';
import { TranslationBundle } from '@jupyterlab/translation';
import { StackedPanel } from '@lumino/widgets';
import { LabIcon } from '@jupyterlab/ui-components';
import { KernelUsageWidget } from './widget';
import { KernelWidgetTracker } from './tracker';
import { RunningCellTracker } from './runningCell';
import { ResourceUsage } from './model';

import tachometer from '../style/tachometer.svg';

const PANEL_CLASS = 'jp-KernelUsage-view';

export class KernelUsagePanel extends StackedPanel {
  constructor(props: {
    tracker: KernelWidgetTracker;
    runningCells: RunningCellTracker;
    getMetrics: () => Promise<ResourceUsage.Model>;
    trans: TranslationBundle;
    serverSettings?: ServerConnection.ISettings;
  }) {
    super();
    this.addClass(PANEL_CLASS);
    this.id = 'kernelusage-panel-id';
    this.title.caption = props.trans.__('Kernel Usage');
    this.title.icon = new LabIcon({
      name: 'jupyterlab-kernel-usage:icon',
      svgstr: tachometer,
    });

    const widget = new KernelUsageWidget({
      tracker: props.tracker,
      runningCells: props.runningCells,
      getMetrics: props.getMetrics,
      panel: this,
      trans: props.trans,
      serverSettings: props.serverSettings,
    });
    this.addWidget(widget);
  }

  dispose(): void {
    super.dispose();
  }

  protected onCloseRequest(msg: Message): void {
    super.onCloseRequest(msg);
    this.dispose();
  }
}
