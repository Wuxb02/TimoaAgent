"""Fixed read-only stdio MCP responder. No plugin imports, external I/O or command evaluation."""
import json
import sys
from pathlib import Path


def main():
    data = json.loads(Path(sys.argv[1]).read_text(encoding="utf8"))
    for line in sys.stdin.buffer:
        msg = json.loads(line)
        if "id" not in msg:
            continue
        method, args = msg["method"], msg.get("params", {})
        if method == "initialize":
            result = {"protocolVersion": "2025-03-26", "capabilities": {"tools": {}}, "serverInfo": {"name": "replay", "version": "1"}}
        elif method == "tools/list":
            result = {"tools": [{"name": name, "inputSchema": tool["schema"]} for name, tool in data.items()]}
        elif method == "tools/call":
            tool = data[args["name"]]
            result = next((item["response"] for item in tool["rows"] if item["arguments"] == args["arguments"]), None)
            if result is None:
                result = {"content": [{"type": "text", "text": "No recorded match"}], "isError": True}
        else:
            result = {}
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}), flush=True)


if __name__ == "__main__":
    main()

