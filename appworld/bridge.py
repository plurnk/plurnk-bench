#!/usr/bin/env python3
"""Host-side AppWorld pure-MCP server stack and official state evaluator bridge.

Exposes AppWorld's 10 non-admin applications (469 tools) over loopback-only
(127.0.0.1) Streamable-HTTP MCP endpoints — either one server per app (default
``per-app`` traffic-jam posture) or one combined ``appworld`` server
(``monolithic`` stress posture) — while keeping ``APPWORLD_ROOT``, ground-truth
bundles, and environment control strictly in-process.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import hashlib
import inspect
import json
import os
import pathlib
import re
import signal
import socket
import subprocess
import sys
import urllib.request
from collections.abc import AsyncIterator
from typing import Any

LFS_POINTER_HEADER = "version https://git-lfs.github.com/spec/v1"
LFS_BUNDLES = (
    "src/appworld/.source/apps.bundle",
    "src/appworld/.source/tests.bundle",
)
VALID_SPLITS = ("train", "dev", "test_normal", "test_challenge")
VALID_TOPOLOGIES = ("per-app", "monolithic")
VALID_OUTPUT_TYPES = (
    "content_only",
    "structured_data_only",
    "both_but_empty_text",
    "both",
    "call_tool_result",
)


def mcp_alias(app_name: str) -> str:
    """Project an AppWorld app_name (e.g. ``simple_note``) to a Plurnk MCP alias."""
    alias = re.sub(r"[^a-z0-9]", "", app_name.lower())
    if not re.fullmatch(r"[a-z][a-z0-9]*", alias):
        raise ValueError(f"AppWorld app {app_name!r} yields no valid Plurnk MCP alias")
    return alias


def parse_lfs_pointer(text: str) -> tuple[str, int] | None:
    """Return ``(sha256_hex, byte_size)`` if ``text`` is a Git LFS pointer, else ``None``."""
    lines = [line.strip() for line in text.strip().splitlines() if line.strip()]
    if not lines or lines[0] != LFS_POINTER_HEADER:
        return None
    oid: str | None = None
    size: int | None = None
    for line in lines[1:]:
        if line.startswith("oid sha256:"):
            oid = line.split("oid sha256:", 1)[1].strip()
        elif line.startswith("size "):
            size = int(line.split("size ", 1)[1].strip())
    if oid is None or not re.fullmatch(r"[0-9a-f]{64}", oid) or size is None or size <= 0:
        raise ValueError(f"Malformed Git LFS pointer: {text!r}")
    return oid, size


def github_slug_from_repo(repository: str) -> str:
    match = re.search(r"github\.com[:/]([^/]+/[^/.]+?)(?:\.git)?$", repository.strip())
    if not match:
        raise ValueError(
            f"Cannot hydrate Git LFS bundle without git-lfs for non-GitHub URL {repository!r}"
        )
    return match.group(1)


def hydrate_lfs_bundles(source_dir: pathlib.Path, repository: str, revision: str) -> list[str]:
    hydrated: list[str] = []
    slug: str | None = None
    for rel in LFS_BUNDLES:
        bundle_path = source_dir / rel
        if not bundle_path.is_file():
            raise FileNotFoundError(f"Expected AppWorld bundle missing: {bundle_path}")
        raw = bundle_path.read_bytes()
        try:
            pointer = parse_lfs_pointer(raw.decode("utf-8"))
        except UnicodeDecodeError:
            pointer = None
        if pointer is None:
            continue
        expected_sha256, expected_size = pointer
        if slug is None:
            slug = github_slug_from_repo(repository)
        url = f"https://media.githubusercontent.com/media/{slug}/{revision}/{rel}"
        with urllib.request.urlopen(url, timeout=120) as response:
            payload = response.read()
        actual_sha256 = hashlib.sha256(payload).hexdigest()
        if len(payload) != expected_size or actual_sha256 != expected_sha256:
            raise RuntimeError(
                f"LFS bundle verification failed for {rel}: "
                f"expected ({expected_size}B, {expected_sha256}), "
                f"got ({len(payload)}B, {actual_sha256})"
            )
        bundle_path.write_bytes(payload)
        hydrated.append(rel)
    return hydrated


def translate_tracker_dict(tracker_dict: dict[str, Any]) -> dict[str, Any]:
    """Translate AppWorld ``TestTracker.to_dict(stats_only=False)`` into ``RewardJson``.

    AppWorld labels goal assertions ``no_op_fail`` (F2P) and collateral-damage
    invariants ``no_op_pass`` (P2P).
    """
    passes: list[dict[str, Any]] = list(tracker_dict.get("passes") or [])
    failures: list[dict[str, Any]] = list(tracker_dict.get("failures") or [])
    num_tests = int(tracker_dict.get("num_tests", len(passes) + len(failures)))
    success = bool(tracker_dict.get("success", False))

    f2p_passed = sum(1 for item in passes if item.get("label") == "no_op_fail")
    f2p_failed = sum(1 for item in failures if item.get("label") == "no_op_fail")
    p2p_passed = sum(1 for item in passes if item.get("label") == "no_op_pass")
    p2p_failed = sum(1 for item in failures if item.get("label") == "no_op_pass")

    f2p_total = f2p_passed + f2p_failed
    p2p_total = p2p_passed + p2p_failed
    passed_total = len(passes)
    partial = 1.0 if num_tests == 0 and success else (passed_total / num_tests if num_tests > 0 else 0.0)

    reward_json: dict[str, Any] = {
        "reward": 1 if success else 0,
        "partial": partial,
    }
    if f2p_total > 0:
        reward_json["f2p_total"] = f2p_total
        reward_json["f2p_passed"] = f2p_passed
    if p2p_total > 0:
        reward_json["p2p_total"] = p2p_total
        reward_json["p2p_passed"] = p2p_passed
    return reward_json


def cmd_bootstrap(args: argparse.Namespace) -> None:
    source_dir = pathlib.Path(args.source_dir).resolve()
    venv_dir = pathlib.Path(args.venv_dir).resolve()
    appworld_root = pathlib.Path(args.appworld_root).resolve()
    revision = args.revision.strip()
    if not re.fullmatch(r"[0-9a-f]{40}", revision):
        raise ValueError(f"Expected 40-char commit SHA for AppWorld revision, got {revision!r}")

    source_dir.parent.mkdir(parents=True, exist_ok=True)
    current_head = ""
    if (source_dir / ".git").exists():
        probe = subprocess.run(
            ["git", "-C", str(source_dir), "rev-parse", "HEAD"],
            capture_output=True,
            text=True,
            check=False,
        )
        if probe.returncode == 0:
            current_head = probe.stdout.strip()
    if current_head != revision:
        if not (source_dir / ".git").exists():
            source_dir.mkdir(parents=True, exist_ok=True)
            subprocess.run(["git", "-C", str(source_dir), "init"], check=True)
            subprocess.run(
                ["git", "-C", str(source_dir), "remote", "add", "origin", args.repository],
                check=True,
            )
        else:
            subprocess.run(
                ["git", "-C", str(source_dir), "remote", "set-url", "origin", args.repository],
                check=True,
            )
        subprocess.run(
            ["git", "-C", str(source_dir), "fetch", "--depth", "1", "origin", revision],
            check=True,
        )
        subprocess.run(
            ["git", "-C", str(source_dir), "checkout", "--detach", "--force", "FETCH_HEAD"],
            check=True,
        )

    hydrated = hydrate_lfs_bundles(source_dir, args.repository, revision)
    venv_python = venv_dir / "bin" / "python"
    appworld_cli = venv_dir / "bin" / "appworld"
    marker_path = venv_dir / ".plurnk-appworld-stamp.json"
    expected_stamp = {
        "revision": revision,
        "excludeNewer": args.exclude_newer,
        "pythonMinor": f"{sys.version_info.major}.{sys.version_info.minor}",
    }
    needs_install = not venv_python.is_file() or not appworld_cli.is_file() or bool(hydrated)
    if not needs_install and marker_path.is_file():
        try:
            needs_install = json.loads(marker_path.read_text("utf-8")) != expected_stamp
        except json.JSONDecodeError:
            needs_install = True
    elif not marker_path.is_file():
        needs_install = True

    if needs_install:
        if not venv_python.is_file():
            subprocess.run(
                ["uv", "venv", str(venv_dir), "--python", args.python_version],
                check=True,
            )
        install_cmd = [
            "uv",
            "pip",
            "install",
            "--reinstall-package",
            "appworld",
            "--python",
            str(venv_python),
        ]
        if args.exclude_newer:
            install_cmd.extend(["--exclude-newer", args.exclude_newer])
        install_cmd.append(f"{source_dir}[mcp]")
        subprocess.run(install_cmd, check=True)
        subprocess.run([str(appworld_cli), "install"], check=True)
        marker_path.write_text(json.dumps(expected_stamp, indent=2) + "\n", encoding="utf-8")

    data_tasks_dir = appworld_root / "data" / "tasks"
    if not data_tasks_dir.is_dir():
        appworld_root.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            [str(appworld_cli), "download", "data", "--root", str(appworld_root)],
            check=True,
        )

    print(
        json.dumps(
            {
                "ok": True,
                "revision": revision,
                "venvPython": str(venv_python),
                "appworldRoot": str(appworld_root),
                "hydratedBundles": hydrated,
            }
        ),
        flush=True,
    )


def _configure_appworld_root(root: str) -> str:
    resolved = os.path.abspath(root)
    os.environ["APPWORLD_ROOT"] = resolved
    from appworld.common.path_store import path_store

    path_store.update_root(resolved)
    return resolved


def cmd_tasks(args: argparse.Namespace) -> None:
    _configure_appworld_root(args.appworld_root)
    from appworld.apps import get_all_apps
    from appworld.collections.api_docs import ApiDocCollection
    from appworld.task import Task, load_task_ids

    if bool(args.task) == bool(args.dataset):
        raise ValueError("Provide exactly one of --task or --dataset")
    if args.dataset:
        if args.dataset not in VALID_SPLITS:
            raise ValueError(f"Dataset must be one of {VALID_SPLITS}, got {args.dataset!r}")
        task_ids = list(load_task_ids(args.dataset))
    else:
        task_ids = [args.task]

    apps = tuple(get_all_apps(skip_admin=True, skip_api_docs=True))
    tool_counts: dict[str, int] = {}
    alias_map: dict[str, str] = {}
    for app in apps:
        alias = mcp_alias(app)
        alias_map[app] = alias
        tool_counts[alias] = len(ApiDocCollection.build(load_apps=(app,)).mcp())

    tasks_meta: list[dict[str, Any]] = []
    for task_id in task_ids:
        loaded = Task.load(task_id=task_id, load_ground_truth=False)
        supervisor = loaded.supervisor
        tasks_meta.append(
            {
                "taskId": task_id,
                "scenarioId": task_id.split("_", 1)[0],
                "instruction": loaded.instruction,
                "datetime": loaded.datetime.isoformat(),
                "supervisor": {
                    "firstName": supervisor.first_name,
                    "lastName": supervisor.last_name,
                    "email": supervisor.email,
                    "phoneNumber": supervisor.phone_number,
                },
            }
        )
        loaded.close()

    print(
        json.dumps(
            {
                "dataset": args.dataset,
                "apps": list(apps),
                "aliases": alias_map,
                "toolCounts": tool_counts,
                "totalTools": sum(tool_counts.values()),
                "tasks": tasks_meta,
            }
        ),
        flush=True,
    )


def _configure_freezegun_ignores() -> None:
    import freezegun

    freezegun.configure(
        extend_ignore_list=[
            "asyncio",
            "anyio",
            "uvicorn",
            "starlette",
            "mcp",
            "httpcore",
            "httpx",
            "h11",
            "selectors",
        ]
    )


def _build_mcp_mount(
    server_label: str,
    load_apps: tuple[str, ...],
    api_docs: list[dict[str, Any]],
    output_type: str,
    world: Any,
    call_lock: asyncio.Lock,
) -> tuple[Any, Any, int]:
    from mcp.types import CallToolResult, TextContent, Tool
    from starlette.responses import PlainTextResponse
    from starlette.types import Receive, Scope, Send

    call_tool_result_fields = getattr(CallToolResult, "model_fields", {})
    supports_structured_content = any(
        field_name in call_tool_result_fields
        for field_name in ("structuredContent", "structured_content")
    )

    async def build_tools() -> list[Tool]:
        tools: list[Tool] = []
        for api_doc in api_docs:
            schema_args: dict[str, Any] = {}
            if output_type in ("structured_data_only", "both"):
                if "outputSchema" in Tool.__annotations__:
                    schema_args["outputSchema"] = api_doc["output_schema"]
                else:
                    schema_args["output_schema"] = {
                        "type": "object",
                        **api_doc["output_schema"],
                    }
            if "inputSchema" in Tool.__annotations__:
                schema_args["inputSchema"] = api_doc["input_schema"]
            else:
                schema_args["input_schema"] = api_doc["input_schema"]
            tools.append(
                Tool(
                    name=api_doc["name"],
                    description=api_doc["description"],
                    **schema_args,
                )
            )
        return tools

    async def invoke_tool(name: str, arguments: dict[str, Any]) -> Any:
        app_name = api_name = name
        if "__" in name:
            app_name, api_name = name.split("__", 1)
        async with call_lock:
            if app_name not in load_apps:
                response: Any = {
                    "response": {
                        "message": f"Tool '{name}' is not served by {server_label}.",
                        "is_error": True,
                    }
                }
            else:
                try:
                    app_apis = getattr(world.apis, app_name)
                    fn = getattr(app_apis, api_name)
                except AttributeError:
                    response = {
                        "response": {
                            "message": f"Tool '{name}' not found.",
                            "is_error": True,
                        }
                    }
                else:
                    try:
                        raw = world.requester.request(
                            _app_name=app_name,
                            _api_name=api_name,
                            raise_on_failure=False,
                            **arguments,
                        )
                        response = {"response": raw}
                    except Exception as exc:  # pragma: no cover - defensive safety net
                        response = {
                            "response": {
                                "message": str(exc),
                                "is_error": True,
                            }
                        }
        response_text = [TextContent(type="text", text=json.dumps(response, indent=2))]
        if not supports_structured_content or output_type == "content_only":
            return response_text
        if output_type == "structured_data_only":
            return response
        if output_type == "both_but_empty_text":
            return [], response
        if output_type == "call_tool_result":
            extra_kwargs: dict[str, Any] = {}
            if "_meta" in CallToolResult.__annotations__:
                extra_kwargs["_meta"] = {}
            else:
                extra_kwargs["meta"] = {}
            if "structuredContent" in CallToolResult.__annotations__:
                extra_kwargs["structuredContent"] = response
            else:
                extra_kwargs["structured_content"] = response
            return CallToolResult(content=response_text, **extra_kwargs)
        return response_text, response

    from mcp.server.lowlevel import Server as LowLevelServer
    from mcp.server.streamable_http_manager import StreamableHTTPSessionManager

    is_mcp_2 = "on_list_tools" in inspect.signature(LowLevelServer).parameters
    if is_mcp_2:
        from mcp.server import Server, ServerRequestContext
        from mcp.types import CallToolRequestParams, ListToolsResult, PaginatedRequestParams

        async def list_tools_v2(
            ctx: ServerRequestContext, params: PaginatedRequestParams | None
        ) -> ListToolsResult:
            return ListToolsResult(tools=await build_tools())

        async def call_tool_v2(
            ctx: ServerRequestContext, params: CallToolRequestParams
        ) -> CallToolResult:
            result = await invoke_tool(params.name, params.arguments or {})
            if isinstance(result, CallToolResult):
                return result
            if isinstance(result, tuple):
                content, structured_content = result
            elif isinstance(result, dict):
                content, structured_content = [], result
            else:
                content, structured_content = result, None
            return CallToolResult(content=content, structured_content=structured_content)

        mcp_server: Any = Server(
            server_label,
            on_list_tools=list_tools_v2,
            on_call_tool=call_tool_v2,
        )
    else:
        mcp_server = LowLevelServer(server_label)

        @mcp_server.list_tools()  # type: ignore[misc]
        async def list_tools_v1() -> list[Tool]:
            return await build_tools()

        @mcp_server.call_tool()  # type: ignore[misc]
        async def call_tool_v1(name: str, arguments: dict[str, Any]) -> Any:
            return await invoke_tool(name, arguments)

    session_manager = StreamableHTTPSessionManager(app=mcp_server, stateless=True)

    async def asgi_handler(scope: Scope, receive: Receive, send: Send) -> None:
        headers = dict(scope.get("headers", []))
        accepts_sse = b"text/event-stream" in headers.get(b"accept", b"")
        if scope["method"] == "GET" and not accepts_sse:
            await PlainTextResponse("OK")(scope, receive, send)
            return
        await session_manager.handle_request(scope, receive, send)

    return session_manager, asgi_handler, len(api_docs)


def _reserve_loopback_socket() -> tuple[socket.socket, int]:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("127.0.0.1", 0))
    sock.listen(128)
    sock.setblocking(False)
    port = int(sock.getsockname()[1])
    return sock, port


def cmd_serve_task(args: argparse.Namespace) -> None:
    _configure_freezegun_ignores()
    _configure_appworld_root(args.appworld_root)
    if args.topology not in VALID_TOPOLOGIES:
        raise ValueError(f"Invalid topology {args.topology!r}; expected {VALID_TOPOLOGIES}")
    if args.output_type not in VALID_OUTPUT_TYPES:
        raise ValueError(
            f"Invalid output_type {args.output_type!r}; expected {VALID_OUTPUT_TYPES}"
        )

    import uvicorn
    from appworld import AppWorld
    from appworld.apps import get_all_apps
    from appworld.apps.lib.models.db import CachedDBHandler
    from appworld.collections.api_docs import ApiDocCollection
    from appworld.evaluator import evaluate_task
    from starlette.applications import Starlette
    from starlette.responses import PlainTextResponse
    from starlette.types import Receive, Scope, Send

    apps = tuple(get_all_apps(skip_admin=True, skip_api_docs=True))
    all_api_docs: list[dict[str, Any]] = list(ApiDocCollection.build(load_apps=apps).mcp())
    docs_by_app: dict[str, list[dict[str, Any]]] = {app_name: [] for app_name in apps}
    for doc in all_api_docs:
        prefix = str(doc["name"]).split("__", 1)[0]
        if prefix in docs_by_app:
            docs_by_app[prefix].append(doc)

    async def serve_async(world: Any) -> None:
        loop = asyncio.get_running_loop()
        call_lock = asyncio.Lock()
        managers: list[Any] = []
        route_handlers: dict[str, Any] = {}
        server_urls: dict[str, str] = {}
        tool_counts: dict[str, int] = {}
        sock, port = _reserve_loopback_socket()

        if args.topology == "per-app":
            for app_name in apps:
                alias = mcp_alias(app_name)
                label = "AppWorld: " + app_name.replace("_", " ").title()
                manager, handler, count = _build_mcp_mount(
                    label,
                    (app_name,),
                    docs_by_app[app_name],
                    args.output_type,
                    world,
                    call_lock,
                )
                managers.append(manager)
                mount_path = f"/mcp/{alias}"
                route_handlers[mount_path] = handler
                server_urls[alias] = f"http://127.0.0.1:{port}{mount_path}"
                tool_counts[alias] = count
        else:
            manager, handler, count = _build_mcp_mount(
                "AppWorld",
                apps,
                all_api_docs,
                args.output_type,
                world,
                call_lock,
            )
            managers.append(manager)
            route_handlers["/mcp/appworld"] = handler
            server_urls["appworld"] = f"http://127.0.0.1:{port}/mcp/appworld"
            tool_counts["appworld"] = count

        @contextlib.asynccontextmanager
        async def lifespan(_app: Starlette) -> AsyncIterator[None]:
            async with contextlib.AsyncExitStack() as stack:
                for manager in managers:
                    await stack.enter_async_context(manager.run())
                yield

        starlette_app = Starlette(debug=False, routes=[], lifespan=lifespan)

        async def root_asgi(scope: Scope, receive: Receive, send: Send) -> None:
            if scope["type"] == "lifespan":
                await starlette_app(scope, receive, send)
                return
            if scope["type"] == "http":
                key = scope.get("path", "").rstrip("/")
                target = route_handlers.get(key)
                if target is not None:
                    await target(scope, receive, send)
                    return
                await PlainTextResponse("Not Found", status_code=404)(scope, receive, send)
                return
            await starlette_app(scope, receive, send)

        config = uvicorn.Config(
            root_asgi,
            host="127.0.0.1",
            port=port,
            log_level="warning",
            access_log=False,
            loop="none",
        )
        uv_server = uvicorn.Server(config)
        # Runner owns SIGINT/SIGTERM orchestration so cleanup always saves DB state cleanly.
        uv_server.install_signal_handlers = lambda: None  # type: ignore[method-assign]

        stop_requested = asyncio.Event()

        def request_stop() -> None:
            stop_requested.set()
            uv_server.should_exit = True

        for sig in (signal.SIGTERM, signal.SIGINT):
            with contextlib.suppress(NotImplementedError):
                loop.add_signal_handler(sig, request_stop)

        async def watch_stdin_eof() -> None:
            reader = asyncio.StreamReader()
            protocol = asyncio.StreamReaderProtocol(reader)
            try:
                transport, _ = await loop.connect_read_pipe(lambda: protocol, sys.stdin)
            except (OSError, ValueError):
                await loop.run_in_executor(None, sys.stdin.buffer.read)
                request_stop()
                return
            try:
                await reader.read()
            finally:
                transport.close()
            request_stop()

        async def announce_when_started() -> None:
            while not uv_server.started and not uv_server.should_exit:
                await asyncio.sleep(0.02)
            if uv_server.should_exit:
                return
            supervisor = world.task.supervisor
            ready_payload = {
                "ready": True,
                "port": port,
                "topology": args.topology,
                "outputType": args.output_type,
                "servers": server_urls,
                "toolCounts": tool_counts,
                "totalTools": sum(tool_counts.values()),
                "task": {
                    "taskId": args.task_id,
                    "scenarioId": args.task_id.split("_", 1)[0],
                    "instruction": world.task.instruction,
                    "datetime": world.task.datetime.isoformat(),
                    "supervisor": {
                        "firstName": supervisor.first_name,
                        "lastName": supervisor.last_name,
                        "email": supervisor.email,
                        "phoneNumber": supervisor.phone_number,
                    },
                },
            }
            print(json.dumps(ready_payload), flush=True)

        stdin_watcher = asyncio.create_task(watch_stdin_eof())
        announcer = asyncio.create_task(announce_when_started())
        try:
            await uv_server.serve(sockets=[sock])
        finally:
            announcer.cancel()
            stdin_watcher.cancel()
            with contextlib.suppress(Exception):
                sock.close()

    saved = False
    task_completed = False
    with AppWorld(
        task_id=args.task_id,
        experiment_name=args.experiment_name,
        raise_on_failure=False,
    ) as world:
        try:
            asyncio.run(serve_async(world))
        finally:
            if not args.preflight:
                task_completed = bool(world.task_completed())
                world.save()
                saved = True

    AppWorld.close_all()
    CachedDBHandler.reset()

    if not args.preflight and saved and args.grade_out:
        tracker = evaluate_task(
            task_id=args.task_id,
            experiment_name=args.experiment_name,
            suppress_errors=True,
            save_report=True,
        )
        CachedDBHandler.reset()
        tracker_dict = tracker.to_dict(stats_only=False)
        reward_json = translate_tracker_dict(tracker_dict)
        grade_out = pathlib.Path(args.grade_out).resolve()
        grade_out.parent.mkdir(parents=True, exist_ok=True)
        grade_out.write_text(
            json.dumps(
                {
                    "taskId": args.task_id,
                    "scenarioId": args.task_id.split("_", 1)[0],
                    "experimentName": args.experiment_name,
                    "taskCompleted": task_completed,
                    "reward": reward_json,
                    "evaluation": tracker_dict,
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )


def cmd_evaluate_dataset(args: argparse.Namespace) -> None:
    _configure_appworld_root(args.appworld_root)
    from appworld.apps.lib.models.db import CachedDBHandler
    from appworld.evaluator import evaluate_dataset, evaluate_tasks

    CachedDBHandler.reset()
    if args.task_ids_json:
        task_ids = json.loads(args.task_ids_json)
        if not isinstance(task_ids, list) or not all(isinstance(x, str) for x in task_ids):
            raise ValueError("--task-ids-json must be a JSON array of task_id strings")
        evaluation_dict = evaluate_tasks(
            task_ids=task_ids,
            experiment_name=args.experiment_name,
            suppress_errors=True,
            include_details=True,
            save_reports=True,
        )
    else:
        if args.dataset not in VALID_SPLITS:
            raise ValueError(f"Dataset must be one of {VALID_SPLITS}, got {args.dataset!r}")
        evaluation_dict = evaluate_dataset(
            experiment_name=args.experiment_name,
            dataset_name=args.dataset,
            suppress_errors=True,
            include_details=True,
            aggregate_only=False,
            save_reports=True,
            print_report=False,
        )
    CachedDBHandler.reset()
    out_path = pathlib.Path(args.out).resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(evaluation_dict, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"ok": True, "out": str(out_path)}), flush=True)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="plurnk-bench AppWorld pure-MCP bridge")
    sub = parser.add_subparsers(dest="command", required=True)

    boot = sub.add_parser("bootstrap", help="Ensure pinned AppWorld venv, bundles, and dataset")
    boot.add_argument("--source-dir", required=True)
    boot.add_argument("--venv-dir", required=True)
    boot.add_argument("--appworld-root", required=True)
    boot.add_argument("--repository", required=True)
    boot.add_argument("--revision", required=True)
    boot.add_argument("--exclude-newer", default="2026-09-04T00:00:00Z")
    boot.add_argument("--python-version", default="3.13")
    boot.set_defaults(func=cmd_bootstrap)

    tasks = sub.add_parser("tasks", help="List task metadata and per-app MCP tool counts")
    tasks.add_argument("--appworld-root", required=True)
    tasks.add_argument("--task", default="")
    tasks.add_argument("--dataset", default="")
    tasks.set_defaults(func=cmd_tasks)

    serve = sub.add_parser("serve-task", help="Serve one AppWorld task over loopback MCP")
    serve.add_argument("--appworld-root", required=True)
    serve.add_argument("--task-id", required=True)
    serve.add_argument("--experiment-name", required=True)
    serve.add_argument("--topology", default="per-app", choices=VALID_TOPOLOGIES)
    serve.add_argument("--output-type", default="content_only", choices=VALID_OUTPUT_TYPES)
    serve.add_argument("--grade-out", default="")
    serve.add_argument("--preflight", action="store_true")
    serve.set_defaults(func=cmd_serve_task)

    ev = sub.add_parser("evaluate-dataset", help="Run official AppWorld dataset evaluation")
    ev.add_argument("--appworld-root", required=True)
    ev.add_argument("--experiment-name", required=True)
    ev.add_argument("--dataset", default="")
    ev.add_argument("--task-ids-json", default="")
    ev.add_argument("--out", required=True)
    ev.set_defaults(func=cmd_evaluate_dataset)

    return parser


def main() -> None:
    parser = build_parser()
    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
