import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from inspect import isawaitable

import psutil
import zmq.asyncio
from jupyter_client.jsonutil import date_default
from jupyter_server.base.handlers import APIHandler
from packaging import version
from tornado import web
from tornado.concurrent import run_on_executor


try:
    import ipykernel

    IPYKERNEL_VERSION = ipykernel.__version__
    USAGE_IS_SUPPORTED = version.parse("6.9.0") <= version.parse(IPYKERNEL_VERSION)
except ImportError:
    USAGE_IS_SUPPORTED = False
    IPYKERNEL_VERSION = None


class ApiHandler(APIHandler):
    executor = ThreadPoolExecutor(max_workers=5)

    # Cache Process instances so cpu_percent() (without interval) can compare
    # against the previous measurement instead of always returning 0.
    _cached_processes = {}

    # Every browser tab polls this endpoint on its own schedule, and they all
    # share the caches above, so each request would otherwise measure the CPU
    # time spent since the previous request of *any* client. Two tabs would then
    # report different averages over differently sized windows, and whichever
    # request lands second would measure over a couple of milliseconds, which
    # reads as 0 or as a large spike. Instead a reading is taken at most once
    # per `ResourceUseDisplay.cpu_sample_interval` and served to every request
    # in between, so clients that poll within that time see the same value.
    _cpu_lock = threading.Lock()
    _cpu_sample = None

    @staticmethod
    def _remembered(process):
        """Return the instance used for this process on the previous request."""
        previous = ApiHandler._cached_processes.get(process.pid)
        # psutil identifies a process by (pid, create_time), so a recycled PID
        # falls back to the fresh instance rather than measuring the new
        # process against the CPU times of the dead one.
        return previous if previous == process else process

    @web.authenticated
    async def get(self):
        """
        Calculate and return current resource usage metrics
        """
        config = self.settings["jupyter_resource_usage_display_config"]

        cur_process = psutil.Process()
        all_processes = [cur_process] + cur_process.children(recursive=True)
        all_processes = [self._remembered(p) for p in all_processes]
        ApiHandler._cached_processes = {p.pid: p for p in all_processes}

        # Get memory information
        rss = 0
        pss = None
        for p in all_processes:
            try:
                info = p.memory_full_info()
                if hasattr(info, "pss"):
                    pss = (pss or 0) + info.pss
                rss += info.rss
            except (psutil.NoSuchProcess, psutil.AccessDenied) as e:
                pass

        if callable(config.mem_limit):
            mem_limit = config.mem_limit(rss=rss, pss=pss)
        else:  # mem_limit is an Int
            mem_limit = config.mem_limit

        limits = {"memory": {"rss": mem_limit, "pss": mem_limit}}
        if config.mem_limit and config.mem_warning_threshold != 0:
            # warn on the same value the frontend displays: PSS when available
            used_memory = pss if pss is not None else rss
            limits["memory"]["warn"] = (mem_limit - used_memory) < (
                mem_limit * config.mem_warning_threshold
            )

        metrics = {"rss": rss, "limits": limits}
        if pss is not None:
            metrics["pss"] = pss

        # Optionally get CPU information
        if config.track_cpu_percent:
            cpu_count = psutil.cpu_count()
            cpu_percent = await self._get_cpu_percent(all_processes)

            if config.cpu_limit != 0:
                limits["cpu"] = {"cpu": config.cpu_limit}
                if config.cpu_warning_threshold != 0:
                    # cpu_limit is a number of CPUs, cpu_percent a percentage of one
                    cpu_limit_percent = config.cpu_limit * 100
                    limits["cpu"]["warn"] = (cpu_limit_percent - cpu_percent) < (
                        cpu_limit_percent * config.cpu_warning_threshold
                    )

            metrics.update(cpu_percent=cpu_percent, cpu_count=cpu_count)

        # Optionally get Disk information
        if config.track_disk_usage:
            try:
                disk_info = psutil.disk_usage(config.disk_path)
            except Exception:
                pass
            else:
                metrics.update(disk_used=disk_info.used, disk_total=disk_info.total)
                limits["disk"] = {"disk": disk_info.total}
                if config.disk_warning_threshold != 0:
                    limits["disk"]["warn"] = (disk_info.total - disk_info.used) < (
                        disk_info.total * config.disk_warning_threshold
                    )

        self.write(json.dumps(metrics))

    @run_on_executor
    def _get_cpu_percent(self, all_processes):
        def get_cpu_percent(p):
            try:
                return p.cpu_percent()
            # Avoid littering logs with stack traces complaining
            # about dead processes having no CPU usage
            except:
                return 0

        config = self.settings["jupyter_resource_usage_display_config"]

        with ApiHandler._cpu_lock:
            now = time.monotonic()
            sample = ApiHandler._cpu_sample
            if sample is not None and now - sample[0] < config.cpu_sample_interval:
                return sample[1]

            cpu_percent = sum([get_cpu_percent(p) for p in all_processes])
            ApiHandler._cpu_sample = (now, cpu_percent)
            return cpu_percent


class KernelUsageHandler(APIHandler):
    @web.authenticated
    async def get(self, matched_part=None, *args, **kwargs):
        if not USAGE_IS_SUPPORTED:
            self.write(
                json.dumps(
                    {
                        "content": {
                            "reason": "not_supported",
                            "kernel_version": IPYKERNEL_VERSION,
                        }
                    }
                )
            )
            return

        config = self.settings["jupyter_resource_usage_display_config"]

        kernel_id = matched_part
        km = self.kernel_manager
        lkm = km.pinned_superclass.get_kernel(km, kernel_id)
        session = lkm.session
        client = lkm.client()

        control_channel = client.control_channel
        usage_request = session.msg("usage_request", {})
        control_channel.send(usage_request)
        poller = zmq.asyncio.Poller()
        control_socket = control_channel.socket
        poller.register(control_socket, zmq.POLLIN)
        timeout_ms = 10_000
        events = dict(await poller.poll(timeout_ms))
        if control_socket not in events:
            out = json.dumps(
                {
                    "content": {"reason": "timeout", "timeout_ms": timeout_ms},
                    "kernel_id": kernel_id,
                }
            )

        else:
            res = client.control_channel.get_msg(timeout=0)
            if isawaitable(res):
                # control_channel.get_msg may return a Future,
                # depending on configured KernelManager class
                res = await res
            if res:
                res["kernel_id"] = kernel_id
            res["content"].update({"host_usage_flag": config.show_host_usage})
            out = json.dumps(res, default=date_default)
        client.stop_channels()
        self.write(out)
