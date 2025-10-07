## Issue Reproduction Instructions

1. Run `npm install`
2. Run `npm run start`
3. Open 2 browsers at http://localhost:3000/master-demo.html
4. Wait for both browsers to connect and load the tools list
5. From the browser that connected **first**, click on any tool (e.g., the single-greeting tool that appears in the tools list)
   - **Expected**: Tool executes and returns response
   - **Actual**: No response from the server
6. From the browser that connected **last**, click on the same tool
   - **Result**: Works as expected

## Issue Description

The issue occurs when multiple MCP clients connect to the same `MCPServer` instance through the master WebSocket endpoint. 

**Root Cause:**
When `handlePostRequest()` receives a `tools/call` request, it correctly uses the session-specific transport (based on the `Mcp-Session-Id` header) to handle the request. The tool handler callback is triggered successfully, but when the response from `handleToolCall()` is returned, it gets stuck and never makes it back to the client.

**Technical Details:**
- The server maintains a map of `sessionId -> transport` instances
- Each transport is correctly associated with its client's session
- The tool call handler is invoked with the correct transport
- However, the response routing mechanism fails to send the result back through the correct transport, causing:
  - The **first connected client** receives no response (timeout/hang)
  - The **last connected client** receives responses correctly
  
This suggests the issue is likely in how the `MCPServer` routes tool call responses back through the transport layer, possibly using a shared/global reference instead of the session-specific transport instance.