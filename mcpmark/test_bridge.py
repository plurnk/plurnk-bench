"""Unit tests for mcpmark/bridge.py ({§mcpmark})."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from mcpmark.bridge import FILESYSTEM_MCP_PACKAGE, upstream_stdio_spec


class McpMarkBridgeTests(unittest.TestCase):
    def test_upstream_stdio_spec_builds_pinned_filesystem_command(self) -> None:
        cmd, args, env = upstream_stdio_spec("filesystem", {"test_directory": "/tmp/work"}, Path("/tmp"))
        self.assertEqual(cmd, "npx")
        self.assertEqual(args, ["-y", FILESYSTEM_MCP_PACKAGE, "/tmp/work"])
        self.assertEqual(env, {})

    def test_upstream_stdio_spec_builds_pinned_postgres_command(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            venv = Path(td)
            (venv / "bin").mkdir()
            pg_bin = venv / "bin" / "postgres-mcp"
            pg_bin.write_text("#!/bin/sh\n")
            cmd, args, env = upstream_stdio_spec(
                "postgres",
                {"host": "127.0.0.1", "port": 5439, "username": "postgres", "password": "pw", "current_database": "chinook"},
                venv,
            )
            self.assertEqual(cmd, str(pg_bin))
            self.assertEqual(args, ["--access-mode=unrestricted"])
            self.assertEqual(env, {"DATABASE_URI": "postgresql://postgres:pw@127.0.0.1:5439/chinook"})

    def test_upstream_stdio_spec_rejects_unsupported_service(self) -> None:
        with self.assertRaises(ValueError):
            upstream_stdio_spec("playwright", {}, Path("/tmp"))


if __name__ == "__main__":
    unittest.main()
