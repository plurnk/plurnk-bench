#!/usr/bin/env python3
"""Host-side MCPMark bridge for plurnk-bench ({§mcpmark}).

Manages MCPMark's pinned local environment (`filesystem` 30 standard tasks + `postgres`
21 standard tasks), bridges the exact pinned upstream stdio MCP server
(`@modelcontextprotocol/server-filesystem@2025.12.18` or `postgres-mcp==0.3.0`) onto a
local Streamable-HTTP MCP server on 127.0.0.1:<port>/mcp for the `no-network` candidate
container, and grades final state offline with MCPMark's official `verify.py` oracle.
"""

from __future__ import annotations

import argparse
import asyncio
import fcntl
import inspect
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from contextlib import AsyncExitStack, asynccontextmanager
from pathlib import Path
from typing import Any

SUPPORTED_SERVICES = ("filesystem", "postgres")
POSTGRES_DATABASES = ("employees", "chinook", "dvdrental", "sports", "lego")
POSTGRES_IMAGE = "pgvector/pgvector:0.8.0-pg17-bookworm"
POSTGRES_CONTAINER = "plurnk-mcpmark-postgres"
POSTGRES_PASSWORD = "password"
POSTGRES_USER = "postgres"
FILESYSTEM_MCP_PACKAGE = "@modelcontextprotocol/server-filesystem@2025.12.18"
POSTGRES_MCP_VERSION = "0.3.0"


def _add_mcpmark_source(source_dir: str) -> Path:
    src_path = Path(source_dir).resolve(strict=True)
    if str(src_path) not in sys.path:
        sys.path.insert(0, str(src_path))
    return src_path


def _reserve_loopback_socket() -> tuple[socket.socket, int]:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("127.0.0.1", 0))
    sock.listen(128)
    sock.setblocking(False)
    return sock, int(sock.getsockname()[1])


def upstream_stdio_spec(service: str, service_config: dict[str, Any], venv_dir: Path) -> tuple[str, list[str], dict[str, str]]:
    """Build exact pinned upstream MCP stdio command for a supported local service."""
    if service == "filesystem":
        test_directory = service_config.get("test_directory")
        if not test_directory:
            raise ValueError("Filesystem state manager did not provide test_directory")
        return ("npx", ["-y", FILESYSTEM_MCP_PACKAGE, str(test_directory)], {})
    if service == "postgres":
        host = service_config.get("host", "127.0.0.1")
        port = service_config.get("port", 5439)
        username = service_config.get("username") or POSTGRES_USER
        password = service_config.get("password") or POSTGRES_PASSWORD
        database = service_config.get("current_database") or service_config.get("database")
        if not database:
            raise ValueError("Postgres state manager did not provide current_database")
        uri = f"postgresql://{username}:{password}@{host}:{port}/{database}"
        pg_mcp_bin = venv_dir / "bin" / "postgres-mcp"
        if not pg_mcp_bin.is_file():
            raise FileNotFoundError(f"postgres-mcp binary missing at {pg_mcp_bin}")
        return (str(pg_mcp_bin), ["--access-mode=unrestricted"], {"DATABASE_URI": uri})
    raise ValueError(f"Unsupported local MCPMark service: {service!r}")


def _ensure_postgres_container(port: int, backup_dir: Path) -> None:
    inspect_res = subprocess.run(
        ["docker", "inspect", "-f", "{{.State.Running}}", POSTGRES_CONTAINER],
        capture_output=True,
        text=True,
    )
    if inspect_res.returncode != 0:
        subprocess.run(["docker", "pull", POSTGRES_IMAGE], check=True)
        subprocess.run(
            [
                "docker", "run", "-d",
                "--name", POSTGRES_CONTAINER,
                "-e", f"POSTGRES_PASSWORD={POSTGRES_PASSWORD}",
                "-e", f"POSTGRES_USER={POSTGRES_USER}",
                "-p", f"127.0.0.1:{port}:5432",
                POSTGRES_IMAGE,
            ],
            check=True,
        )
    elif inspect_res.stdout.strip() != "true":
        subprocess.run(["docker", "start", POSTGRES_CONTAINER], check=True)

    # Wait for pg_isready inside the container.
    for _ in range(45):
        ready = subprocess.run(
            ["docker", "exec", POSTGRES_CONTAINER, "pg_isready", "-U", POSTGRES_USER],
            capture_output=True,
            text=True,
        )
        if ready.returncode == 0:
            break
        time.sleep(1)
    else:
        raise RuntimeError(f"PostgreSQL container {POSTGRES_CONTAINER} did not become ready")

    # Restore all 5 base MCPMark databases inside the container (matching PG17 server version).
    backup_dir.mkdir(parents=True, exist_ok=True)
    for db_name in POSTGRES_DATABASES:
        exists_res = subprocess.run(
            [
                "docker", "exec", POSTGRES_CONTAINER,
                "psql", "-U", POSTGRES_USER, "-tAc",
                f"SELECT 1 FROM pg_database WHERE datname='{db_name}'",
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        if exists_res.stdout.strip() == "1":
            continue
        backup_file = backup_dir / f"{db_name}.backup"
        if not backup_file.is_file():
            sys.stderr.write(f"Downloading MCPMark postgres backup: {db_name}.backup\n")
            subprocess.run(
                [
                    "curl", "-fsSL", "-o", str(backup_file),
                    f"https://storage.mcpmark.ai/postgres/{db_name}.backup",
                ],
                check=True,
            )
        subprocess.run(
            ["docker", "exec", POSTGRES_CONTAINER, "createdb", "-U", POSTGRES_USER, db_name],
            check=True,
        )
        subprocess.run(
            ["docker", "cp", str(backup_file), f"{POSTGRES_CONTAINER}:/tmp/{db_name}.backup"],
            check=True,
        )
        restore = subprocess.run(
            [
                "docker", "exec", POSTGRES_CONTAINER,
                "pg_restore", "-U", POSTGRES_USER, "-d", db_name,
                "--no-owner", "--no-privileges", f"/tmp/{db_name}.backup",
            ],
            capture_output=True,
            text=True,
        )
        subprocess.run(
            ["docker", "exec", POSTGRES_CONTAINER, "rm", "-f", f"/tmp/{db_name}.backup"],
            capture_output=True,
        )
        if restore.returncode != 0 and "errors ignored on restore" not in (restore.stderr or "").lower():
            # Verify tables exist even when pg_restore exits 1 due to benign extension/role warnings.
            tbl_check = subprocess.run(
                [
                    "docker", "exec", POSTGRES_CONTAINER,
                    "psql", "-U", POSTGRES_USER, "-d", db_name, "-tAc",
                    "SELECT count(*) FROM information_schema.tables WHERE table_schema='public'",
                ],
                capture_output=True,
                text=True,
            )
            if tbl_check.returncode != 0 or int((tbl_check.stdout or "0").strip() or "0") == 0:
                raise RuntimeError(f"pg_restore failed for {db_name}: {restore.stderr}")


def cmd_bootstrap(args: argparse.Namespace) -> None:
    source_dir = Path(args.source_dir).resolve()
    venv_dir = Path(args.venv_dir).resolve()
    python_bin = venv_dir / "bin" / "python"

    if not (source_dir / ".git").exists():
        source_dir.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            ["git", "clone", "--depth", "1", args.repository, str(source_dir)],
            check=True,
        )
        if args.revision:
            subprocess.run(["git", "-C", str(source_dir), "fetch", "--depth", "1", "origin", args.revision], check=True)
            subprocess.run(["git", "-C", str(source_dir), "checkout", args.revision], check=True)

    marker = venv_dir / ".mcpmark-ready-v3"
    if not marker.is_file() or not python_bin.is_file():
        subprocess.run(["uv", "venv", "--clear", "--python", args.python_version, str(venv_dir)], check=True)
        # Upstream postgres-mcp==0.3.0 pins pglast==7.2.0 (deleted from PyPI -> 404)
        # and imports mcp.server.fastmcp (removed in mcp 2.x).
        override_file = venv_dir / "uv-overrides.txt"
        override_file.write_text("pglast>=7.20,<8\n", encoding="utf-8")
        subprocess.run(
            [
                "uv", "pip", "install", "--python", str(python_bin),
                "--override", str(override_file),
                "numpy>=1.26.0",
                "psycopg2-binary>=2.9.10,<3",
                "pyyaml>=6.0.2,<7",
                "python-dotenv>=1.1.1,<2",
                "mcp>=1.19.0,<2",
                "uvicorn>=0.30.0",
                "starlette>=0.40.0",
                f"postgres-mcp=={POSTGRES_MCP_VERSION}",
                "openai>=1.96.1",
                "litellm==1.80.0",
                "pgdumplib>=3.1.0,<4",
            ],
            check=True,
        )
        marker.write_text("ok\n", encoding="utf-8")

    if args.with_postgres:
        _ensure_postgres_container(args.postgres_port, source_dir / "postgres_state")

    print(json.dumps({"ok": True, "venvPython": str(python_bin), "sourceDir": str(source_dir)}))


def cmd_tasks(args: argparse.Namespace) -> None:
    _add_mcpmark_source(args.source_dir)
    from src.mcp_services.filesystem.filesystem_task_manager import FilesystemTaskManager
    from src.mcp_services.postgres.postgres_task_manager import PostgresTaskManager

    services = list(SUPPORTED_SERVICES) if args.service == "all" else [args.service]
    out: list[dict[str, Any]] = []
    for svc in services:
        if svc == "filesystem":
            tm = FilesystemTaskManager(task_suite="standard")
        elif svc == "postgres":
            tm = PostgresTaskManager(task_suite="standard")
        else:
            raise ValueError(f"Unsupported service: {svc}")
        for task in tm.discover_all_tasks():
            out.append({
                "service": svc,
                "categoryId": task.category_id,
                "taskId": str(task.task_id),
                "name": f"{task.category_id}/{task.task_id}",
                "instruction": tm.get_task_instruction(task),
            })
    print(json.dumps({"tasks": out}))


def cmd_serve(args: argparse.Namespace) -> None:
    source_dir = _add_mcpmark_source(args.source_dir)
    venv_dir = Path(args.venv_dir).resolve()
    service = args.service
    if service not in SUPPORTED_SERVICES:
        raise ValueError(f"Unsupported local MCPMark service: {service!r}")

    if service == "filesystem":
        from src.mcp_services.filesystem.filesystem_state_manager import FilesystemStateManager
        from src.mcp_services.filesystem.filesystem_task_manager import FilesystemTaskManager

        os.environ["FILESYSTEM_TEST_ROOT"] = str(source_dir / "test_environments")
        tm = FilesystemTaskManager(task_suite="standard")
        sm: Any = FilesystemStateManager(test_root=source_dir / "test_environments")
    else:
        from src.mcp_services.postgres.postgres_state_manager import PostgresStateManager
        from src.mcp_services.postgres.postgres_task_manager import PostgresTaskManager

        os.environ["POSTGRES_HOST"] = "127.0.0.1"
        os.environ["POSTGRES_PORT"] = str(args.postgres_port)
        os.environ["POSTGRES_USERNAME"] = POSTGRES_USER
        os.environ["POSTGRES_PASSWORD"] = POSTGRES_PASSWORD
        _ensure_postgres_container(args.postgres_port, source_dir / "postgres_state")
        tm = PostgresTaskManager(task_suite="standard")
        sm = PostgresStateManager(
            host="127.0.0.1",
            port=args.postgres_port,
            username=POSTGRES_USER,
            password=POSTGRES_PASSWORD,
        )

    matched = tm.filter_tasks(args.task)
    if len(matched) != 1:
        raise ValueError(f"Task selector {args.task!r} matched {len(matched)} tasks in {service}")
    task = matched[0]
    instruction = tm.get_task_instruction(task)

    if service == "postgres":
        lock_path = venv_dir / ".postgres-template.lock"
        with open(lock_path, "w", encoding="utf-8") as lock_fh:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
            try:
                if not sm.set_up(task):
                    raise RuntimeError(f"State setup failed for {service}:{task.name}")
            finally:
                fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)
    elif not sm.set_up(task):
        raise RuntimeError(f"State setup failed for {service}:{task.name}")

    service_config = sm.get_service_config_for_agent() or {}
    if service == "postgres":
        service_config = {
            **service_config,
            "host": "127.0.0.1",
            "port": args.postgres_port,
            "username": POSTGRES_USER,
            "password": POSTGRES_PASSWORD,
        }
    cmd, cmd_args, cmd_env = upstream_stdio_spec(service, service_config, venv_dir)

    import uvicorn
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client
    from mcp.server.lowlevel import Server as LowLevelServer
    from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
    from mcp.types import CallToolResult, Tool
    from starlette.applications import Starlette
    from starlette.responses import PlainTextResponse
    from starlette.types import Receive, Scope, Send

    async def _run_server_and_grade() -> None:
        sock, port = _reserve_loopback_socket()
        final_text = ""
        try:
            async with AsyncExitStack() as stack:
                params = StdioServerParameters(command=cmd, args=cmd_args, env={**os.environ, **cmd_env})
                read_s, write_s = await stack.enter_async_context(stdio_client(params))
                upstream = await stack.enter_async_context(ClientSession(read_s, write_s))
                await asyncio.wait_for(upstream.initialize(), timeout=60)
                listed = await asyncio.wait_for(upstream.list_tools(), timeout=60)
                cached_tools: list[Tool] = list(listed.tools)

                upstream_lock = asyncio.Lock()

                async def list_tools_impl() -> list[Tool]:
                    return cached_tools

                async def call_tool_impl(name: str, arguments: dict[str, Any]) -> CallToolResult:
                    async with upstream_lock:
                        return await upstream.call_tool(name, arguments or {})

                is_mcp_2 = "on_list_tools" in inspect.signature(LowLevelServer).parameters
                if is_mcp_2:
                    from mcp.server import Server, ServerRequestContext
                    from mcp.types import CallToolRequestParams, ListToolsResult, PaginatedRequestParams

                    async def _list_v2(_ctx: ServerRequestContext, _p: PaginatedRequestParams | None) -> ListToolsResult:
                        return ListToolsResult(tools=await list_tools_impl())

                    async def _call_v2(_ctx: ServerRequestContext, p: CallToolRequestParams) -> CallToolResult:
                        return await call_tool_impl(p.name, p.arguments or {})

                    mcp_server: Any = Server(service, on_list_tools=_list_v2, on_call_tool=_call_v2)
                else:
                    mcp_server = LowLevelServer(service)

                    @mcp_server.list_tools()  # type: ignore[misc]
                    async def _list_v1() -> list[Tool]:
                        return await list_tools_impl()

                    @mcp_server.call_tool(validate_input=False)  # type: ignore[misc]
                    async def _call_v1(name: str, arguments: dict[str, Any]) -> Any:
                        res = await call_tool_impl(name, arguments)
                        return res

                session_manager = StreamableHTTPSessionManager(app=mcp_server, stateless=True)

                async def asgi_handler(scope: Scope, receive: Receive, send: Send) -> None:
                    headers = dict(scope.get("headers", []))
                    accepts_sse = b"text/event-stream" in headers.get(b"accept", b"")
                    if scope["method"] == "GET" and not accepts_sse:
                        await PlainTextResponse("OK")(scope, receive, send)
                        return
                    await session_manager.handle_request(scope, receive, send)

                @asynccontextmanager
                async def lifespan(_app: Starlette):
                    async with session_manager.run():
                        yield

                starlette_app = Starlette(debug=False, routes=[], lifespan=lifespan)

                async def root_asgi(scope: Scope, receive: Receive, send: Send) -> None:
                    if scope["type"] == "lifespan":
                        await starlette_app(scope, receive, send)
                        return
                    if scope["type"] == "http":
                        if scope.get("path", "").rstrip("/") == "/mcp":
                            await asgi_handler(scope, receive, send)
                            return
                        await PlainTextResponse("Not Found", status_code=404)(scope, receive, send)
                        return
                    await starlette_app(scope, receive, send)

                config = uvicorn.Config(root_asgi, host="127.0.0.1", port=port, log_level="error", access_log=False)
                server = uvicorn.Server(config)
                server.install_signal_handlers = lambda: None  # type: ignore[method-assign]
                serve_task = asyncio.create_task(server.serve(sockets=[sock]))
                while not server.started and not serve_task.done():
                    await asyncio.sleep(0.05)

                ready_payload = {
                    "ready": True,
                    "port": port,
                    "service": service,
                    "servers": {service: f"http://127.0.0.1:{port}/mcp"},
                    "toolCounts": {service: len(cached_tools)},
                    "totalTools": len(cached_tools),
                    "task": {
                        "service": service,
                        "categoryId": task.category_id,
                        "taskId": str(task.task_id),
                        "name": f"{task.category_id}/{task.task_id}",
                        "instruction": instruction,
                    },
                }
                sys.stdout.write(json.dumps(ready_payload) + "\n")
                sys.stdout.flush()

                loop = asyncio.get_running_loop()
                line = await loop.run_in_executor(None, sys.stdin.readline)
                if line and line.strip().startswith("{"):
                    try:
                        msg = json.loads(line)
                        if isinstance(msg.get("finalText"), str):
                            final_text = msg["finalText"]
                    except Exception:
                        pass

                server.should_exit = True
                await serve_task
        finally:
            try:
                sock.close()
            except Exception:
                pass

        if not args.preflight and args.grade_out:
            with tempfile.TemporaryDirectory() as td:
                messages_path = Path(td) / "messages.json"
                messages_path.write_text(
                    json.dumps([{"role": "assistant", "content": final_text}], indent=2),
                    encoding="utf-8",
                )
                sm.set_verification_environment(str(messages_path))
                try:
                    res = tm.execute_task(task, {"output": [{"role": "assistant", "content": final_text}]})
                finally:
                    os.environ.pop("MCP_MESSAGES", None)
                grade_payload = {
                    "service": service,
                    "categoryId": task.category_id,
                    "taskId": str(task.task_id),
                    "name": f"{task.category_id}/{task.task_id}",
                    "success": bool(res.success),
                    "reward": {"reward": 1 if res.success else 0, "partial": 1.0 if res.success else 0.0},
                    "verificationOutput": res.verification_output,
                    "verificationError": res.verification_error,
                    "errorMessage": res.error_message,
                }
                out_path = Path(args.grade_out)
                out_path.parent.mkdir(parents=True, exist_ok=True)
                out_path.write_text(json.dumps(grade_payload, indent=2) + "\n", encoding="utf-8")

    try:
        asyncio.run(_run_server_and_grade())
    finally:
        try:
            sm.clean_up(task)
        except Exception as exc:
            sys.stderr.write(f"cleanup warning: {exc}\n")


def main() -> None:
    parser = argparse.ArgumentParser(description="MCPMark host bridge for plurnk-bench")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_boot = sub.add_parser("bootstrap")
    p_boot.add_argument("--source-dir", required=True)
    p_boot.add_argument("--venv-dir", required=True)
    p_boot.add_argument("--repository", required=True)
    p_boot.add_argument("--revision", default="")
    p_boot.add_argument("--python-version", default="3.12")
    p_boot.add_argument("--postgres-port", type=int, default=5439)
    p_boot.add_argument("--with-postgres", action="store_true")
    p_boot.set_defaults(func=cmd_bootstrap)

    p_tasks = sub.add_parser("tasks")
    p_tasks.add_argument("--source-dir", required=True)
    p_tasks.add_argument("--service", default="all", choices=["all", *SUPPORTED_SERVICES])
    p_tasks.set_defaults(func=cmd_tasks)

    p_serve = sub.add_parser("serve")
    p_serve.add_argument("--source-dir", required=True)
    p_serve.add_argument("--venv-dir", required=True)
    p_serve.add_argument("--service", required=True, choices=list(SUPPORTED_SERVICES))
    p_serve.add_argument("--task", required=True)
    p_serve.add_argument("--postgres-port", type=int, default=5439)
    p_serve.add_argument("--grade-out", default="")
    p_serve.add_argument("--preflight", action="store_true")
    p_serve.set_defaults(func=cmd_serve)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
