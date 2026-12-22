"""One-shot readonly transport for native DSH tools; the MCP adapter owns the contract."""
import argparse
import asyncio
import json
import sys

from .mcp import create_server, result
from ...core.tool_help import READ_TOOLS


async def catalog(root):
    server = create_server(root, mode='readonly')
    return [tool.model_dump(include={'name', 'description', 'inputSchema'})
            for tool in await server.list_tools()]


async def call(root, request):
    if (not isinstance(request, dict) or set(request) != {'tool', 'arguments'}
            or not isinstance(request['tool'], str) or not isinstance(request['arguments'], dict)):
        return result({'ok': False, 'error': 'invalid-tool-arguments'})
    if request['tool'] not in READ_TOOLS:
        return result({'ok': False, 'error': 'knowledge-readonly'})
    return await create_server(root, mode='readonly', primary_context=True).call_tool(request['tool'], request['arguments'])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', required=True)
    parser.add_argument('--catalog', action='store_true')
    args = parser.parse_args()
    if args.catalog:
        print(json.dumps(asyncio.run(catalog(args.root)), ensure_ascii=False, indent=2))
        return
    raw = sys.stdin.buffer.read(65537)
    try:
        if len(raw) > 65536:
            raise ValueError('request too large')
        request = json.loads(raw)
    except (ValueError, UnicodeError):
        response = result({'ok': False, 'error': 'invalid-tool-arguments'})
    else:
        response = asyncio.run(call(args.root, request))
    # The same bounded canonical JSON text that the MCP server would publish.
    print(response.content[0].text)


if __name__ == '__main__':
    main()
