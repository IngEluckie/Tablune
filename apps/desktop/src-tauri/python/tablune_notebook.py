"""Run one local IPython kernel for Tablune's notebook supervisor."""

import asyncio
import json
import os
import subprocess
import sys
import tempfile

from queue import Empty

MAX_OUTPUT = 4 * 1024 * 1024
MAX_MESSAGE = 8 * 1024 * 1024
MAX_ITEMS = 400

# Kernel output travels over Jupyter channels. Reserve this stream for IPC.
protocol = sys.stdout
sys.stdout = sys.stderr


def send(event, **values):
    protocol.write(json.dumps({"event": event, **values}, ensure_ascii=True, allow_nan=False))
    protocol.write("\n")
    protocol.flush()


class Outputs:
    def __init__(self):
        self.items = []
        self.displays = {}
        self.size = 0
        self.truncated = False
        self.clear_pending = False

    def clear(self):
        self.items.clear()
        self.displays.clear()
        self.size = 0
        self.truncated = False
        self.clear_pending = False
        send("clear")

    def append(self, output, display_id=None, update=False):
        if self.clear_pending:
            self.clear()
        if update and display_id not in self.displays:
            return
        size = len(json.dumps(output, ensure_ascii=True, allow_nan=False))
        if update:
            size *= len(self.displays[display_id])
        if self.truncated or self.size + size > MAX_OUTPUT or len(self.items) >= MAX_ITEMS:
            if not self.truncated:
                self.truncated = True
                notice = {
                    "output_type": "stream", "name": "stderr",
                    "text": "\n[Tablune: se alcanzó el límite de salida de la celda.]\n",
                }
                self.items.append(notice)
                send("output", output=notice)
            return
        self.size += size
        if update:
            for index in self.displays[display_id]:
                self.items[index] = {**self.items[index], **{
                    key: output[key] for key in ("data", "metadata")
                }}
            # The authoritative output list is sent at completion.
        else:
            if display_id:
                self.displays.setdefault(display_id, []).append(len(self.items))
            self.items.append(output)
            send("output", output=output)

    def handle(self, message):
        kind = message["msg_type"]
        content = message["content"]
        display_id = None
        if kind == "clear_output":
            if content.get("wait"):
                self.clear_pending = True
            else:
                self.clear()
            return
        if kind == "stream":
            output = {key: content[key] for key in ("name", "text")}
        elif kind == "error":
            output = {key: content[key] for key in ("ename", "evalue", "traceback")}
        elif kind in ("execute_result", "display_data", "update_display_data"):
            output = {key: content[key] for key in ("data", "metadata")}
            if kind == "execute_result":
                output["execution_count"] = content["execution_count"]
            display_id = content.get("transient", {}).get("display_id")
        else:
            return
        output["output_type"] = kind
        self.append(output, display_id, update=kind == "update_display_data")


async def main(connection_dir):
    try:
        from jupyter_client import AsyncKernelManager
        from jupyter_client.kernelspec import KernelSpec, KernelSpecManager
        import ipykernel  # noqa: F401
    except ImportError:
        send("fatal", message="El entorno de Python necesita ipykernel y jupyter_client. Instala ipykernel en ese entorno o elige otro intérprete.")
        return

    class LocalPython(KernelSpecManager):
        def get_kernel_spec(self, kernel_name):
            return KernelSpec(
                argv=[sys.executable, "-m", "ipykernel_launcher", "-f", "{connection_file}"],
                display_name="Python 3", language="python",
            )

    manager = AsyncKernelManager(
        kernel_name="tablune-python",
        kernel_spec_manager=LocalPython(),
        connection_file=os.path.join(connection_dir, "kernel.json"),
        **({"transport": "ipc", "ip": os.path.join(connection_dir, "socket")} if os.name == "posix" else {}),
    )
    client = None
    execution = None

    async def execute(source):
        nonlocal client
        try:
            if client is None:
                await manager.start_kernel(stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                client = manager.client()
                client.start_channels()
                await client.wait_for_ready(timeout=20)
                send("ready")
            outputs = Outputs()
            request = client.execute(source, allow_stdin=False, stop_on_error=True)
            while True:
                try:
                    message = await client.get_iopub_msg(timeout=1)
                except Empty:
                    if not await manager.is_alive():
                        raise RuntimeError("El kernel de Python se cerró")
                    continue
                if message["parent_header"].get("msg_id") != request:
                    continue
                if message["msg_type"] == "status" and message["content"]["execution_state"] == "idle":
                    break
                outputs.handle(message)
            while True:
                reply = await client.get_shell_msg(timeout=5)
                if reply["parent_header"].get("msg_id") == request:
                    break
            content = reply["content"]
            send("done", outputs=outputs.items, execution_count=content.get("execution_count"),
                 failed=content["status"] != "ok")
        except Exception as error:
            send("fatal", message=f"El kernel de Python no pudo completar la ejecución: {error}")

    try:
        while True:
            line = await asyncio.to_thread(sys.stdin.buffer.readline, MAX_MESSAGE)
            if not line or len(line) >= MAX_MESSAGE:
                break
            command = json.loads(line)
            if command["kind"] == "execute":
                execution = asyncio.create_task(execute(command["source"]))
            elif command["kind"] == "interrupt" and execution and not execution.done() and client:
                try:
                    await manager.interrupt_kernel()
                except Exception:
                    send("fatal", message="No se pudo interrumpir el kernel de Python")
    finally:
        if execution and not execution.done():
            execution.cancel()
            await asyncio.gather(execution, return_exceptions=True)
        if client:
            client.stop_channels()
        if manager.has_kernel:
            await manager.shutdown_kernel(now=True)


if __name__ == "__main__":
    try:
        with tempfile.TemporaryDirectory(prefix="tablune-kernel-") as directory:
            asyncio.run(main(directory))
    except BrokenPipeError:
        pass
