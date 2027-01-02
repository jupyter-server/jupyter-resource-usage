**[Installation](#installation)** |
**[Configuration](#configuration)** |
**[Resources Displayed](#resources-displayed)** |
**[Contributing](#contributing)**

# jupyter-resource-usage

![Github Actions Status](https://github.com/jupyter-server/jupyter-resource-usage/workflows/Tests/badge.svg)
[![Binder](https://mybinder.org/badge_logo.svg)](https://mybinder.org/v2/gh/jupyter-server/jupyter-resource-usage/main)
[![PyPI](https://img.shields.io/pypi/v/jupyter-resource-usage)](https://pypi.python.org/pypi/jupyter-resource-usage)
[![conda-forge](https://img.shields.io/conda/vn/conda-forge/jupyter-resource-usage.svg)](https://anaconda.org/conda-forge/jupyter-resource-usage)
[![PyPI](https://img.shields.io/pypi/l/jupyter-resource-usage)](https://pypi.python.org/pypi/jupyter-resource-usage)
[![GitHub](https://img.shields.io/badge/issue_tracking-github-blue?logo=github)](https://github.com/jupyter-server/jupyter-resource-usage/issues)

![Screenshot with memory limit](./doc/statusbar.png)

Jupyter Resource Usage is an extension for Jupyter Notebooks and JupyterLab that
displays an indication of how much resources your current notebook server and
its children (kernels, terminals, etc) are using. This is displayed in the
status bar in the JupyterLab and notebook, refreshing every 5s.

Kernel resource usage can be displayed in a sidebar for IPython kernels with
[ipykernel](https://github.com/ipython/ipykernel) >= 6.9.0, in the kernel's and
in the Jupyter server's environment (the server checks for it in its own
environment). Some values came in later versions (`hostname` in 6.9.1, `pid` in
6.13.0, `cpu_count` in 6.14.0); older kernels show them as "Not available".

![Screenshot for kernel usage](./doc/kernel-usage.png)

The kernel usage is available for Notebook 7.x too which can be enabled at
`View -> Right Sidebar -> Show Kernel Usage`. In the case of JupyterLab interface, it is
enough to click `tachometer` icon on the right sidebar.

The package provides an alternative frontend for the `jupyter-resource-usage` metrics:

![screencast](./doc/topbar.gif)

Previously, this extension used to be distributed with
[jupyterlab-system-monitor](https://github.com/jtpio/jupyterlab-system-monitor) package.
Starting from `1.0.0`, the alternative frontend has been integrated into the
current repository. Check [Alternative frontend](#enable-alternative-frontend) section
on how to enable and configure this alternative frontend.

**Note** that for JupyterLab 3.x and 2.x, users should install the alternative frontend
from [jupyterlab-system-monitor](https://github.com/jtpio/jupyterlab-system-monitor).

## Installation

### JupyterLab 4.x and Notebook 7.x

You should install the latest version `>=1.0.0` for JupyterLab 4 compatability.

```bash
pip install jupyter-resource-usage
```

Or with `conda`:

```bash
conda install -c conda-forge jupyter-resource-usage
```

### JupyterLab 3.x and Notebook 6.x

You should pin the versions to `<1.0.0`

```bash
pip install 'jupyter-resource-usage<1.0.0'
```

Or with `conda`:

```bash
conda install -c conda-forge 'jupyter-resource-usage<1.0.0'
```

**If your notebook version is < 5.3**, you need to enable the extension manually.

```
jupyter serverextension enable --py jupyter_resource_usage --sys-prefix
jupyter nbextension install --py jupyter_resource_usage --sys-prefix
jupyter nbextension enable --py jupyter_resource_usage --sys-prefix
```

## Configuration

### Memory Limit

`jupyter-resource-usage` can display a memory limit (but not enforce it). You can set this
in several ways:

1. `MEM_LIMIT` environment variable. This is set by [JupyterHub](https://github.com/jupyterhub/jupyterhub/)
   if using a spawner that supports it.
2. In the commandline when starting `jupyter notebook`, as `--ResourceUseDisplay.mem_limit`.
3. In your Jupyter notebook [traitlets](https://traitlets.readthedocs.io/en/stable/) config file

The limit needs to be set as an integer in Bytes.

### Memory usage warning threshold

![Screenshot with memory warning](./doc/statusbar-warn.png)

The background of the resource display can be changed to red when the user is near a memory limit.
The threshold for this warning can be configured as a fraction of the memory limit.

If you want to flash the warning to the user when they are within 10% of the memory limit, you
can set the parameter `--ResourceUseDisplay.mem_warning_threshold=0.1`.

### Host information

If you want to hide host information from the Kernel Usage sidebar
you can set `--ResourceUseDisplay.show_host_usage=False` to hide `Host CPU` and `Host Virtual Memory` information.
The default is set as `True`, i.e. show all the information.

![Screenshot for kernel usage with limited info](./doc/kernel-usage-limited-info.png)

### CPU Usage

`jupyter-resource-usage` can also track CPU usage and report a `cpu_percent` value as part of the `/api/metrics/v1` response.

You can set the `cpu_limit` in several ways:

1. `CPU_LIMIT` environment variable. This is set by [JupyterHub](https://github.com/jupyterhub/jupyterhub/)
   if using a spawner that supports it.
2. In the command line when starting `jupyter notebook`, as `--ResourceUseDisplay.cpu_limit`.
3. In your Jupyter notebook [traitlets](https://traitlets.readthedocs.io/en/stable/) config file

The limit corresponds to the number of cpus the user has access to, but does not enforce it.

Additionally, you can set the `track_cpu_percent` trait to enable CPU usage tracking (disabled by default):

```python
c = get_config()
c.ResourceUseDisplay.track_cpu_percent = True
```

As a command line argument:

```bash
jupyter notebook --ResourceUseDisplay.track_cpu_percent=True
```

When `track_cpu_percent` is set to `True`, status will report CPU utilisation along with
memory:

![Screenshot with CPU and memory](./doc/statusbar-cpu.png)

`cpu_percent` is the average CPU usage since the previous measurement. The server takes a new
measurement at most once every `cpu_sample_interval` seconds (2 by default) and serves that
measurement to the requests in between, so browser tabs that poll within that time of each other
show the same value. Keep it below the refresh interval of the clients (5 seconds by default).

### Disk [partition] Usage

`jupyter-resource-usage` can also track disk usage [of a defined partition] and report the `total` and `used` values as part of the `/api/metrics/v1` response.

You enable tracking by setting the `track_disk_usage` trait (disabled by default):

```python
c = get_config()
c.ResourceUseDisplay.track_disk_usage = True
```

The values are from the partition containing the folder in the trait `disk_path` (which defaults to `/home/jovyan`). If this path does not exist, disk usage information is omitted from the display.

Mirroring CPU and Memory, the trait `disk_warning_threshold` signifies when to flag a usage warning, and like the others, it defaults to `0.1` (10% remaining)

![Screenshot with Disk, CPU, and memory](./doc/statusbar_disk.png)

### Disable Prometheus Metrics

Prometheus metric reporting is on by default. To disable it, use:

```
--ResourceUseDisplay.enable_prometheus_metrics=False
```

## Enable alternative frontend

By default, the alternative frontend is disabled. To enable it, users should go to
`Settings -> Settings Editor -> Resource Usage Indicator` which will render following
form

![jupyterlab_setting](./doc/settings.png)

By checking "Enable resource usage indicators" and refreshing the browser tab will
render the alternative frontend in the topbar.

Users can change the label and refresh rate for the alternative frontend using settings
editor.

(The vertical bars are included by default, to help separate the three indicators.)

## Resources Displayed

Currently the server extension reports disk usage, memory usage and CPU usage. Other metrics will be added in the future as needed.

Memory usage will show the PSS whenever possible (Linux only feature), and default to RSS otherwise.

The notebook extension currently doesn't show CPU usage, only memory usage.

### Kernel usage sidebar

While the Kernel Usage sidebar is visible, it asks the kernel for its usage every 5 seconds, through the Jupyter server. It also asks once when you switch to another kernel or a restart ends, even if the sidebar is closed. When it can't show the usage, it says why instead of showing empty or zero values:

| What the sidebar shows                                                                         | Why                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Switch to a notebook or console to see kernel usage details."                                 | No notebook or console is selected.                                                                                                                                                                                                                             |
| "No active kernel found."                                                                      | The selected notebook or console has no kernel yet (it is still starting) or no kernel at all, for example because "No Kernel" was chosen or the kernel was shut down.                                                                                          |
| "Loading…"                                                                                     | The sidebar has asked the kernel and is waiting for its first answer.                                                                                                                                                                                           |
| "Checking whether this kernel reports usage…"                                                  | The kernel hasn't answered yet, and wasn't idle when it was first asked (for example, it was starting), so that timeout doesn't tell whether it reports usage. The sidebar asks again at the next update.                                                       |
| "This kernel doesn't report resource usage."                                                   | The kernel never answered a usage request while it was idle, so the sidebar stops asking it. As this is only a guess, it asks again after the kernel restarts while its notebook or console is selected. For ipykernel kernels it says which version is needed. |
| "The Jupyter server doesn't request kernel usage."                                             | The server only asks kernels for their usage if its own environment has ipykernel >= 6.9.0, so the kernel was never asked. For ipykernel kernels, the sidebar says which version is needed and shows the one it found there, if any.                            |
| "Not available" next to a value                                                                | The kernel answered but didn't report that value, for example because psutil isn't installed in the kernel's environment, or the value doesn't exist on that platform. A missing value is never shown as `0`.                                                   |
| Host CPU "Not available: IPyKernel leaves it out when it reads 0%"                             | ipykernel leaves the host CPU value out whenever it reads 0%, which it always does on its first reading after the kernel starts.                                                                                                                                |
| "The kernel didn't answer in time" with the last values greyed out and their age               | The kernel didn't answer within 10 seconds, for example because it is busy in a long call that holds the Python GIL.                                                                                                                                            |
| "Couldn't get kernel usage from the server" with the last values greyed out and their age      | The request to the Jupyter server failed, for example because the server returned an error or can't be reached.                                                                                                                                                 |
| "No kernel usage in the last answer (reason: …)" with the last values greyed out and their age | The server answered with a reason this version of the sidebar doesn't know.                                                                                                                                                                                     |
| "Kernel restarting…"                                                                           | The kernel is restarting. The values of the previous process are cleared, and no requests are sent until the restart is over.                                                                                                                                   |
| "The kernel is not running."                                                                   | The kernel is shutting down or has died.                                                                                                                                                                                                                        |
| "Kernel usage could not be displayed."                                                         | The sidebar failed to display the usage. If only the values failed, it tries again with the next answer; otherwise, when you switch to another notebook or console.                                                                                             |

## Contributing

If you would like to contribute to the project, please read the [`CONTRIBUTING.md`](CONTRIBUTING.md). The `CONTRIBUTING.md` file
explains how to set up a development installation and how to run the test suite.
