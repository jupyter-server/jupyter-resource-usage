# Server configuration for integration tests.
#
# !! Never use this configuration in production because it
# opens the server to the world and provide access to JupyterLab
# JavaScript objects through the global window variable.
from jupyterlab.galata import configure_jupyter_server

c = get_config()  # noqa: F821

configure_jupyter_server(c)

# CPU and disk usage are off by default; turn them on so the tests also cover
# the CPU and disk parts of the status bar item and the top bar indicators.
c.ResourceUseDisplay.track_cpu_percent = True
c.ResourceUseDisplay.track_disk_usage = True

# Uncomment to set server log level to debug level
# c.ServerApp.log_level = "DEBUG"
