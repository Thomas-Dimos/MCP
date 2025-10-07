import express from "express";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import { WebSocketServer } from 'ws';
import { createMcpHttpServer } from "./mcpHttpServer.js";
import { MCPClient } from "../client/mcpClient.js";

// Configure paths
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 3000;
const MCP_HTTP_PORT = process.env.MCP_HTTP_PORT || 3101;

// Create the MCP server with StreamableHTTP support
const { app: mcpApp, server: mcpServer } = createMcpHttpServer({ port: MCP_HTTP_PORT });

// Create a simple web server to serve static files
const webApp = express();
webApp.use(cors());
webApp.use(express.json()); // Add JSON parsing middleware
webApp.use(express.static(path.join(__dirname, "../web")));

// MCP Client instance for API endpoints
let mcpClient = null;
const MCP_SERVER_URL = `http://localhost:${MCP_HTTP_PORT}/mcp`;

// Store WebSocket connections and their associated MCP clients
const wsConnections = new Map(); // wsId -> { ws, mcpClient, pendingElicitations }
let wsIdCounter = 0;

// Master WebSocket endpoint for all MCP operations
function setupMasterWebSocket(server) {
  const wss = new WebSocketServer({ 
    server,
    path: '/api/mcp/master'
  });

  wss.on('connection', async (ws, req) => {
    const wsId = ++wsIdCounter;
    console.log(`[Master WS] Client ${wsId} connected`);

    // Initialize connection data
    const connectionData = {
      ws: ws,
      mcpClient: null,
      pendingElicitations: new Map() // elicitationId -> { resolve, reject }
    };
    wsConnections.set(wsId, connectionData);

    // Send welcome message
    ws.send(JSON.stringify({
      type: 'connected',
      wsId: wsId,
      timestamp: new Date().toISOString()
    }));

    // Auto-connect to MCP server immediately after WebSocket connection
    try {
      console.log(`[Master WS] Auto-connecting MCP client for ${wsId}...`);
      const connectResult = await handleConnect(wsId, {});
      
      // Notify client that auto-connect completed
      ws.send(JSON.stringify({
        type: 'autoConnected',
        wsId: wsId,
        success: connectResult.success,
        timestamp: new Date().toISOString(),
        data: connectResult
      }));
      
      console.log(`[Master WS] ✅ Auto-connect successful for client ${wsId}`);
    } catch (error) {
      console.error(`[Master WS] ❌ Auto-connect failed for client ${wsId}:`, error);
      
      // Notify client about auto-connect failure
      ws.send(JSON.stringify({
        type: 'autoConnectError',
        wsId: wsId,
        error: error.message,
        timestamp: new Date().toISOString()
      }));
    }

    // Handle incoming messages
    ws.on('message', async (data) => {
      try {
        const message = JSON.parse(data.toString());
        await handleMasterMessage(wsId, message);
      } catch (error) {
        console.error(`[Master WS] Error handling message from ${wsId}:`, error);
        ws.send(JSON.stringify({
          type: 'error',
          requestId: message?.requestId,
          error: error.message
        }));
      }
    });

    // Handle disconnection
    ws.on('close', async () => {
      console.log(`[Master WS] Client ${wsId} disconnected`);
      
      const data = wsConnections.get(wsId);
      if (data) {
        // Clean up pending elicitations
        for (const [elicitId, pending] of data.pendingElicitations) {
          pending.reject(new Error('WebSocket connection closed'));
        }
        
        // Disconnect MCP client
        if (data.mcpClient) {
          try {
            await data.mcpClient.disconnect();
          } catch (error) {
            console.error(`[Master WS] Error disconnecting MCP client for ${wsId}:`, error);
          }
        }
      }
      
      wsConnections.delete(wsId);
    });

    ws.on('error', (error) => {
      console.error(`[Master WS] WebSocket error for ${wsId}:`, error);
    });
  });

  return wss;
}

// Handle messages from WebSocket clients
async function handleMasterMessage(wsId, message) {
  const connection = wsConnections.get(wsId);
  if (!connection) {
    throw new Error('Invalid WebSocket connection');
  }

  const { ws, mcpClient, pendingElicitations } = connection;
  const { type, requestId, data } = message;

  console.log(`[Master WS] Handling ${type} from client ${wsId}`, data);

  try {
    let response;

    switch (type) {
      case 'connect':
        response = await handleConnect(wsId, data);
        break;
      
      case 'disconnect':
        response = await handleDisconnect(wsId);
        break;
      
      case 'status':
        response = handleStatus(wsId);
        break;
      
      case 'listTools':
        response = await handleListTools(wsId);
        break;
      
      case 'callTool':
        response = await handleCallTool(wsId, data);
        break;
      
      case 'quickCall':
        response = await handleQuickCall(data);
        break;
      
      case 'parseToolCall':
        response = handleParseToolCall(data);
        break;
      
      case 'elicitationResponse':
        response = await handleElicitationResponse(wsId, data);
        break;
      
      default:
        throw new Error(`Unknown message type: ${type}`);
    }

    // Send response back to client
    ws.send(JSON.stringify({
      type: 'response',
      requestId: requestId,
      responseType: type,
      data: response
    }));

  } catch (error) {
    console.error(`[Master WS] Error handling ${type}:`, error);
    ws.send(JSON.stringify({
      type: 'error',
      requestId: requestId,
      error: error.message
    }));
  }
}

// Handler functions for each operation
async function handleConnect(wsId, data) {
  const connection = wsConnections.get(wsId);
  
  console.log(`[Master WS] Connecting MCP client for ${wsId}`);
  connection.mcpClient = new MCPClient(MCP_SERVER_URL);
  
  // Set up elicitation handler to use WebSocket
  // This handler is called by the MCPClient when the MCP server requests elicitation
  connection.mcpClient.setElicitationHandler(async (request) => {
    console.log(`[Master WS] 🔔 Elicitation request received for client ${wsId}`);
    console.log(`[Master WS] 📋 Request details:`, JSON.stringify(request, null, 2));
    
    return new Promise((resolve, reject) => {
      const elicitationId = `elicit_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      
      console.log(`[Master WS] 📤 Sending elicitation ${elicitationId} to UI via WebSocket`);
      
      // Store the promise resolvers
      connection.pendingElicitations.set(elicitationId, { resolve, reject });
      
      try {
        // Send elicitation request to client via WebSocket
        connection.ws.send(JSON.stringify({
          type: 'elicitationRequest',
          elicitationId: elicitationId,
          request: request
        }));
        
        console.log(`[Master WS] ✅ Elicitation ${elicitationId} sent, waiting for user response...`);
      } catch (error) {
        console.error(`[Master WS] ❌ Failed to send elicitation ${elicitationId}:`, error);
        connection.pendingElicitations.delete(elicitationId);
        reject(new Error(`Failed to send elicitation request: ${error.message}`));
        return;
      }
      
      // Set timeout (60 seconds for user to respond)
      // setTimeout(() => {
      //   if (connection.pendingElicitations.has(elicitationId)) {
      //     console.warn(`[Master WS] ⏰ Elicitation ${elicitationId} timed out after 60 seconds`);
      //     connection.pendingElicitations.delete(elicitationId);
      //     reject(new Error('Elicitation request timed out - user did not respond within 60 seconds'));
      //   }
      // }, 60000); // 60 second timeout
    });
  });
  
  // Set up notification callback to forward MCP server notifications to the browser via WebSocket
  connection.mcpClient.onNotification = (notification) => {
    console.log(`[Master WS] 📢 Notification for client ${wsId}:`, notification);
    
    try {
      connection.ws.send(JSON.stringify({
        type: 'notification',
        notification: notification
      }));
    } catch (error) {
      console.error(`[Master WS] ❌ Failed to forward notification to client ${wsId}:`, error);
    }
  };

  const result = await connection.mcpClient.connect();
  return result;
}

async function handleDisconnect(wsId) {
  const connection = wsConnections.get(wsId);
  
  if (connection.mcpClient) {
    await connection.mcpClient.disconnect();
    connection.mcpClient = null;
    console.log(`[Master WS] Disconnected MCP client for ${wsId}`);
    return { success: true, message: 'Disconnected from MCP server' };
  } else {
    return { success: true, message: 'Already disconnected' };
  }
}

function handleStatus(wsId) {
  const connection = wsConnections.get(wsId);
  
  if (connection.mcpClient && connection.mcpClient.isConnected()) {
    const status = connection.mcpClient.getStatus();
    return { success: true, connected: true, ...status };
  } else {
    return { success: true, connected: false };
  }
}

async function handleListTools(wsId) {
  const connection = wsConnections.get(wsId);
  
  if (!connection.mcpClient || !connection.mcpClient.isConnected()) {
    throw new Error('Not connected to MCP server');
  }
  
  return await connection.mcpClient.listTools();
}

async function handleCallTool(wsId, data) {
  const connection = wsConnections.get(wsId);
  
  if (!connection.mcpClient || !connection.mcpClient.isConnected()) {
    throw new Error('Not connected to MCP server');
  }
  
  const { toolName, args } = data;
  console.log(`[Master WS] 🔧 Calling tool "${toolName}" for client ${wsId}`);
  console.log(`[Master WS] 📥 Tool arguments:`, JSON.stringify(args, null, 2));
  
  try {
    // This call may trigger elicitation if the tool needs more information
    // The elicitation handler set up in handleConnect() will handle the flow:
    // 1. MCPClient receives elicitation from MCP server
    // 2. Calls our handler which sends request to UI via WebSocket
    // 3. Waits for UI response (Promise)
    // 4. UI sends elicitationResponse message
    // 5. handleElicitationResponse resolves the Promise
    // 6. MCPClient continues and completes the tool call
    const result = await connection.mcpClient.callTool(toolName, args);
    
    console.log(`[Master WS] ✅ Tool "${toolName}" completed successfully for client ${wsId}`);
    return result;
  } catch (error) {
    console.error(`[Master WS] ❌ Tool "${toolName}" failed for client ${wsId}:`, error.message);
    throw error;
  }
}

async function handleQuickCall(data) {
  const { toolName, args } = data;
  console.log(`[Master WS] Quick calling tool ${toolName} with:`, args);
  
  return await MCPClient.quickToolCall(MCP_SERVER_URL, toolName, args);
}

function handleParseToolCall(data) {
  const { input } = data;
  if (!input) {
    throw new Error('Input string required');
  }
  
  const tempClient = new MCPClient();
  const result = tempClient.parseToolCall(input);
  return { success: true, ...result };
}

async function handleElicitationResponse(wsId, data) {
  const connection = wsConnections.get(wsId);
  const { elicitationId, action, content } = data;
  
  console.log(`[Master WS] 📨 Elicitation response received for client ${wsId}`);
  console.log(`[Master WS] 🆔 Elicitation ID: ${elicitationId}`);
  console.log(`[Master WS] 🎯 Action: ${action}`);
  if (content) {
    console.log(`[Master WS] 📦 Content:`, JSON.stringify(content, null, 2));
  }
  
  // Find pending elicitation
  const pending = connection.pendingElicitations.get(elicitationId);
  if (!pending) {
    const error = `Elicitation request ${elicitationId} not found or already handled`;
    console.error(`[Master WS] ❌ ${error}`);
    throw new Error(error);
  }
  
  // Validate action
  const validActions = ['accept', 'decline', 'cancel'];
  if (!validActions.includes(action)) {
    throw new Error(`Invalid action: ${action}. Must be one of: ${validActions.join(', ')}`);
  }
  
  // Resolve the pending elicitation Promise
  // This will unblock the MCPClient's elicitation handler which is waiting
  connection.pendingElicitations.delete(elicitationId);
  
  console.log(`[Master WS] ✅ Resolving elicitation ${elicitationId} with action: ${action}`);
  pending.resolve({
    action: action,
    content: action === 'accept' ? content : undefined
  });
  
  console.log(`[Master WS] 🔄 Elicitation resolved, tool execution will continue...`);
  
  return { success: true, message: 'Elicitation response processed' };
}

const webServer = webApp.listen(PORT, () => {
  console.log(`[WEB] 🎯 Master WebSocket demo at http://localhost:${PORT}/master-demo.html`);
  
  // Setup WebSocket server after HTTP server is listening
  setupMasterWebSocket(webServer);
  console.log('[WS]  ✅ Master WebSocket server initialized');
});

// CRITICAL FIX: Set HTTP server timeout to 5 minutes to support elicitation
// This allows WebSocket connections and long-running operations to work properly
webServer.timeout = 300000; // 5 minutes in milliseconds
webServer.keepAliveTimeout = 300000; // 5 minutes
webServer.headersTimeout = 310000; // Slightly more than keepAliveTimeout

// Cleanup on exit
process.on('SIGINT', async () => {
  console.log('\n[APP] 🛑 Shutting down...');
  
  // Disconnect all WebSocket MCP clients
  for (const [wsId, connection] of wsConnections.entries()) {
    if (connection.mcpClient) {
      try {
        await connection.mcpClient.disconnect();
        console.log(`[APP] WebSocket client ${wsId} disconnected`);
      } catch (error) {
        console.error(`[APP] Error disconnecting WebSocket client ${wsId}:`, error);
      }
    }
  }
  wsConnections.clear();
  
  // Disconnect REST API MCP client
  if (mcpClient) {
    try {
      await mcpClient.disconnect();
      console.log('[APP] REST API MCP client disconnected');
    } catch (error) {
      console.error('[APP] Error disconnecting REST API MCP client:', error);
    }
  }
  
  webServer.close();
  mcpServer.close();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  console.log('\n[APP] 🛑 Shutting down...');
  
  // Disconnect all WebSocket MCP clients
  for (const [wsId, connection] of wsConnections.entries()) {
    if (connection.mcpClient) {
      try {
        await connection.mcpClient.disconnect();
        console.log(`[APP] WebSocket client ${wsId} disconnected`);
      } catch (error) {
        console.error(`[APP] Error disconnecting WebSocket client ${wsId}:`, error);
      }
    }
  }
  wsConnections.clear();
  
  // Disconnect REST API MCP client
  if (mcpClient) {
    try {
      await mcpClient.disconnect();
      console.log('[APP] REST API MCP client disconnected');
    } catch (error) {
      console.error('[APP] Error disconnecting REST API MCP client:', error);
    }
  }
  
  webServer.close(); 
  mcpServer.close();
  process.exit(0);
});
