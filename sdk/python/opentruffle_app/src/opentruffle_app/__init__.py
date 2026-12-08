"""opentruffle app SDK: MCP tools (foreground) and JSONL context cycles (background).

See docs/app-sdk.md in the opentruffle repository.
"""

from .app import App, ToolContext, ToolError, ToolSpec
from .cycle import AuthFailure, CycleContext, run_cycle
from .env import AppEnv, CoreError, McpClientError, Priority, call_tool, submit_text
from .schema import SchemaError, function_schema, type_to_schema, validate

__version__ = "0.1.0"

__all__ = [
    "App",
    "AppEnv",
    "AuthFailure",
    "CoreError",
    "CycleContext",
    "McpClientError",
    "Priority",
    "SchemaError",
    "ToolContext",
    "ToolError",
    "ToolSpec",
    "__version__",
    "call_tool",
    "function_schema",
    "run_cycle",
    "submit_text",
    "type_to_schema",
    "validate",
]
